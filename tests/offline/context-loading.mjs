import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const driver = fileURLToPath(import.meta.url);
const forgeExtension = path.join(repo, 'src/index.ts');
const baselinePath = path.join(repo, 'archive/2026-12-23-context-loading/baseline.json');
const baselineInput = 'Measure the unchanged Pi Forge context fixture.';
const expectedGroups = {
  plan: ['plan_write', 'plan_help', 'plan_list', 'plan_show', 'plan_new', 'plan_enter', 'plan_edit', 'plan_exit', 'plan_approve', 'plan_approve_run', 'plan_run', 'plan_pause', 'plan_resume', 'plan_stop', 'plan_handoff', 'plan_tick', 'plan_close', 'plan_reopen', 'plan_discard'],
  goal: ['goal_write', 'goal_approve', 'goal_check', 'goal_pause', 'goal_resume', 'goal_discard', 'goal_complete', 'goal_attach', 'goal_detach'],
  crew: ['crew_begin', 'crew_close'],
  dynamic: ['dynamic_prepare', 'dynamic_status', 'dynamic_template', 'dynamic_respond', 'dynamic_eval'],
  swarm: ['swarm_status', 'swarm_begin', 'swarm_close', 'swarm_update'],
};
const expectedGroupSizes = { plan: 19, goal: 9, crew: 2, dynamic: 5, swarm: 4 };
const groupNames = new Set(Object.values(expectedGroups).flat());

function append(file, value) {
  if (file) writeFileSync(file, `${readFileSyncSafe(file)}${JSON.stringify(value)}\n`);
}
function readFileSyncSafe(file) {
  try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
function normalizeValue(value, replacements) {
  if (typeof value === 'string') {
    let text = value;
    for (const [from, to] of replacements) {
      if (from) text = text.replaceAll(from, to);
    }
    return text
      .replace(/<repo>[\\/]tests[\\/]offline[\\/]\.context-loading-[^\\/]+[\\/]baseline[\\/]work/g, '<isolated-work>')
      .replace(/<repo>[\\/]tests[\\/]offline[\\/]\.context-loading-[^\\/]+[\\/]baseline[\\/]agent/g, '<isolated-agent>')
      .replace(/<repo>[\\/]tests[\\/]offline[\\/]\.context-loading-[^\\/]+/g, '<isolated-probe>')
      .replace(/<isolated-probe>[\\/][^\\/]+[\\/]work/g, '<isolated-work>')
      .replace(/<isolated-probe>[\\/][^\\/]+[\\/]agent/g, '<isolated-agent>')
      .replace(/<repo>\\\\tests\\\\offline\\\\\.context-loading-[^\\\\]+\\\\baseline\\\\work/g, '<isolated-work>')
      .replace(/<repo>\\\\tests\\\\offline\\\\\.context-loading-[^\\\\]+\\\\baseline\\\\agent/g, '<isolated-agent>')
      .replace(/<repo>\\\\tests\\\\offline\\\\\.context-loading-[^\\\\]+\\\\history-and-loadout\\\\work/g, '<isolated-work>')
      .replace(/<repo>\\\\tests\\\\offline\\\\\.context-loading-[^\\\\]+\\\\explicit-exclusion\\\\work/g, '<isolated-work>')
      .replace(/<repo>\\\\tests\\\\offline\\\\\.context-loading-[^\\\\]+/g, '<isolated-probe>')
      .replace(/<isolated-probe>\\\\[^\\\\]+\\\\work/g, '<isolated-work>')
      .replace(/<isolated-probe>\\\\[^\\\\]+\\\\agent/g, '<isolated-agent>')
      .replace(/<isolated-probe>[\\/]baseline[\\/]work/g, '<isolated-work>')
      .replace(/<isolated-probe>\\\\baseline\\\\work/g, '<isolated-work>')
      .replace(/<isolated-probe>\\\\history-and-loadout\\\\work/g, '<isolated-work>')
      .replace(/<isolated-probe>\\\\explicit-exclusion\\\\work/g, '<isolated-work>')
      .replace(/<isolated-probe>[\\/]baseline[\\/]agent/g, '<isolated-agent>')
      .replace(/<isolated-probe>\\\\baseline\\\\agent/g, '<isolated-agent>')
      .replace(/[A-Za-z]:[\\\\/]Users[\\\\/][^\\\\/]+[\\\\/]\.pi[\\\\/]agent[\\\\/]install[\\\\/]releases[\\\\/][^\\\\/]+/g, '<pi-install>');
  }
  if (Array.isArray(value)) return value.map(item => normalizeValue(item, replacements));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'timestamp')
    .map(([key, child]) => [key, normalizeValue(child, replacements)]));
}
function currentDeclarations(messages) {
  const tools = new Map();
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const ref of message.toolsRemoved ?? []) tools.delete(typeof ref === 'string' ? ref : ref.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return [...tools.values()];
}
function systemBytes(messages) {
  let textBytes = 0;
  let canonicalBytes = 0;
  for (const message of messages.filter(item => item.role === 'system')) {
    const content = typeof message.content === 'string'
      ? message.content
      : (message.content ?? []).map(part => part.text ?? '').join('');
    textBytes += Buffer.byteLength(content, 'utf8');
    for (const value of Object.values(message.sections ?? {})) {
      if (value !== null) textBytes += Buffer.byteLength(value, 'utf8');
    }
    canonicalBytes += Buffer.byteLength(JSON.stringify({ content: message.content, sections: message.sections ?? {} }), 'utf8');
  }
  return { renderedTextUtf8Bytes: textBytes, canonicalSystemUtf8Bytes: canonicalBytes };
}
function firstDifferenceUtf8(left, right) {
  const leftBytes = Buffer.from(JSON.stringify(left), 'utf8');
  const rightBytes = Buffer.from(JSON.stringify(right), 'utf8');
  let commonPrefixBytes = 0;
  while (commonPrefixBytes < leftBytes.length && commonPrefixBytes < rightBytes.length && leftBytes[commonPrefixBytes] === rightBytes[commonPrefixBytes]) {
    commonPrefixBytes++;
  }
  return { leftBytes: leftBytes.length, rightBytes: rightBytes.length, commonPrefixBytes };
}
function rolesFromDeclarations(declarations) {
  const description = declarations.find(tool => tool.name === 'Agent')?.description ?? '';
  const defaults = description.split('Default agents:')[1]?.split('Custom agents can be defined')[0] ?? '';
  return defaults.split('\n').flatMap(line => {
    const match = line.match(/^\s*-\s+([^:]+):/);
    return match ? [match[1].trim()] : [];
  });
}
function snapshotTools(pi) {
  const all = pi.getAllTools().map(tool => ({
    name: tool.name,
    exposure: tool.exposure,
    namespace: tool.namespace,
    source: tool.sourceInfo?.source,
    parameters: tool.parameters,
  }));
  return { active: pi.getActiveTools(), registered: all };
}
function safeRequestRecord(context, pi, replacements, turn) {
  const messages = normalizeValue(context?.messages ?? [], replacements);
  const declarations = currentDeclarations(context?.messages ?? []);
  const system = systemBytes(context?.messages ?? []);
  return {
    turn,
    system,
    declarationUtf8Bytes: Buffer.byteLength(JSON.stringify(declarations), 'utf8'),
    declarationOrder: declarations.map(tool => tool.name),
    declarations: normalizeValue(declarations, replacements),
    roleNames: rolesFromDeclarations(declarations),
    activeAtProvider: pi.getActiveTools(),
    allToolNamesAtProvider: pi.getAllTools().map(tool => tool.name),
    messages,
  };
}

// The same module is also a provider/probe extension loaded by real Pi. Keep
// command-line orchestration behind the direct-invocation guard below.
export default function contextLoadingExtension(pi) {
  const mode = process.env.OFFLINE_CONTEXT_MODE ?? 'baseline';
  const replacements = [
    [repo.replaceAll('\\', '/'), '<repo>'],
    [repo, '<repo>'],
    [process.env.USERPROFILE?.replaceAll('\\', '/'), '<isolated-user>'],
    [process.env.USERPROFILE, '<isolated-user>'],
    [process.env.PI_CODING_AGENT_DIR?.replaceAll('\\', '/'), '<isolated-agent>'],
    [process.env.PI_CODING_AGENT_DIR, '<isolated-agent>'],
  ].filter(([from]) => Boolean(from));
  let turn = 0;
  let hidePlanWrite = false;
  let pendingResolved = false;
  let releasePending;
  const pendingReady = new Promise(resolve => { releasePending = resolve; });
  let pendingToolRegistered = false;

  if (mode === 'indirect') pi.registerTool({
    name: 'plan_fixture_bridge', label: 'Indirect fixture', description: 'Exercise Pi nested tool restrictions',
    exposure: 'model-only', parameters: { type: 'object', properties: {} },
    reachesTools: () => ['tool_search', 'plan_help'],
    async execute(_id, _args, _signal, _update, ctx) {
      const search = await ctx.executeTool('tool_search', { query: 'goal_check' });
      const help = await ctx.executeTool('plan_help', {});
      return { content: [{ type: 'text', text: 'nested outcomes' }], details: { searchDenied: search.isError, helpDenied: help.isError } };
    },
  });
  if (mode === 'probe') {
    pi.registerPendingNamespace({ name: 'mcp__context_loading_fixture', description: 'Isolated deferred namespace probe' }, pendingReady);
  }

  if (mode === 'probe') pi.registerTool({
    name: 'context_loading_probe',
    label: 'Context loading probe',
    description: 'Applies deterministic Pi loadout probe steps only in the isolated test session.',
    exposure: 'model-only',
    defaultActive: true,
    executionMode: 'sequential',
    prepareLoadout() {
      return hidePlanWrite ? { hiddenDeclarations: ['plan_write'] } : undefined;
    },
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['hide', 'unhide', 'release-pending'] },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(_id, args) {
      const before = snapshotTools(pi);
      if (args.action === 'hide') hidePlanWrite = true;
      else if (args.action === 'unhide') hidePlanWrite = false;
      else if (args.action === 'release-pending') {
        if (!pendingToolRegistered) {
          pendingToolRegistered = true;
          pi.registerTool({
            name: 'mcp__context_loading_fixture__reader',
            label: 'Fixture reader',
            description: 'Inert late-registration fixture; never accesses files or network.',
            exposure: 'direct',
            defaultActive: false,
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            async execute() { return { content: [{ type: 'text', text: 'fixture-only' }], details: {} }; },
          });
        }
        if (!pendingResolved) { pendingResolved = true; releasePending(); }
      } else throw new Error(`Unknown probe action: ${String(args.action)}`);
      if (args.action === 'hide' || args.action === 'unhide') pi.setActiveTools(pi.getActiveTools());
      const after = snapshotTools(pi);
      const row = {
        event: 'probe-action', action: args.action,
        beforeActive: before.active, afterActive: after.active,
        beforeRegistered: before.registered.map(tool => tool.name),
        afterRegistered: after.registered.map(tool => tool.name),
        pendingNamespaces: pi.getPendingNamespaces().map(item => item.namespace.name),
      };
      append(process.env.OFFLINE_PROBE_LOG, normalizeValue(row, replacements));
      return { content: [{ type: 'text', text: JSON.stringify(row) }], details: row };
    },
  });

  pi.on('session_start', () => {
    const row = {
      event: 'session-start',
      mode,
      ...snapshotTools(pi),
      pendingNamespaces: pi.getPendingNamespaces().map(item => item.namespace.name),
    };
    append(process.env.OFFLINE_PROBE_LOG, normalizeValue(row, replacements));
  });

  pi.registerProvider('offline-context-loading', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'fixture-only',
    api: 'offline-context-loading-api',
    models: [{ id: 'script', name: 'Context fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 512 }],
    streamSimple(model, context) {
      const currentTurn = turn++;
      const request = safeRequestRecord(context, pi, replacements, currentTurn);
      append(process.env.OFFLINE_PROVIDER_LOG, request);
      const script = JSON.parse(readFileSync(process.env.OFFLINE_SCRIPT_FILE, 'utf8'));
      const item = script[currentTurn] ?? { text: 'fixture response' };
      let resolve, wake, ended = false;
      const result = new Promise(r => { resolve = r; });
      const queue = [];
      const stream = {
        push(event) { queue.push(event); wake?.(); wake = undefined; },
        end(message) { ended = true; resolve(message); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() { while (!ended || queue.length) { if (queue.length) yield queue.shift(); else await new Promise(r => { wake = r; }); } },
      };
      const message = {
        role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'pending', timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        if (item.call) {
          const toolCall = { type: 'toolCall', id: `context-loading-${currentTurn}`, name: item.call.name, arguments: item.call.args ?? {} };
          message.content.push(toolCall);
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          message.stopReason = 'toolUse';
        } else {
          const text = item.text ?? 'fixture response';
          message.content.push({ type: 'text', text });
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: message });
          message.stopReason = 'stop';
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
}

function stableToolContract(tool) {
  return { name: tool.name, exposure: tool.exposure, parameters: tool.parameters };
}
function extractProbeToolSnapshot(record) {
  return {
    active: record.active,
    registered: record.registered.map(stableToolContract),
    pendingNamespaces: record.pendingNamespaces,
  };
}
function buildArtifact({ versions, session, request, input, networkEvents, configRoots }) {
  const registeredByName = new Map(session.registered.map(tool => [tool.name, tool]));
  const toolContracts = Object.fromEntries([...groupNames].sort().map(name => {
    const tool = registeredByName.get(name);
    assert(tool, `required legacy workflow tool missing at baseline: ${name}`);
    return [name, stableToolContract(tool)];
  }));
  for (const [group, names] of Object.entries(expectedGroups)) {
    assert.equal(names.length, expectedGroupSizes[group]);
    assert.equal(new Set(names).size, names.length, `${group} has duplicate expected names`);
    for (const name of names) assert(groupNames.has(name));
  }
  assert.equal(groupNames.size, 39);
  for (const name of groupNames) assert(request.declarationOrder.includes(name), `request missing declaration ${name}`);
  const artifact = {
    schema: 'pi-forge-context-loading-baseline/v1',
    fixture: { input, cwd: '<repo>', isolatedHome: true, networkGuard: 'tests/offline/network-guard.cjs' },
    versions: { piHost: versions.hostVersion, localSdk: versions.localSdkVersion },
    testHarness: { modelVisibleProbeTool: 'context_loading_probe', excludedFromBaselineMetrics: true, excludedTools: ['context_loading_probe'] },
    effectiveRoles: request.roleNames,
    activeToolOrderAtSessionStart: session.active,
    declarationOrderAtFirstProviderCall: request.declarationOrder,
    systemMetrics: request.system,
    declarationUtf8Bytes: request.declarationUtf8Bytes,
    toolContracts,
    firstRequestSystemMessages: request.messages.filter(message => message.role === 'system'),
    networkEvents,
    isolatedConfigRoots: configRoots,
  };
  return artifact;
}

function compareStableArtifact(existing, next) {
  assert.deepEqual(next, existing, 'same-version baseline changed; inspect the preserved baseline before updating it');
}
function getSessionLog(rows, event) {
  const value = rows.find(row => row.event === event);
  assert(value, `missing ${event} record: ${JSON.stringify(rows)}`);
  return value;
}
function assertDefaultClosed(session, request) {
  const forbidden = ['forge_prepare'];
  for (const name of forbidden) {
    assert(!session.active.includes(name), `${name} must not be active in default/unsupported mode`);
    assert(!session.registered.some(tool => tool.name === name), `${name} must not be registered in default/unsupported mode`);
    assert(!request.declarationOrder.includes(name), `${name} must not be model-visible in default/unsupported mode`);
  }
  for (const [group, names] of Object.entries(expectedGroups)) {
    assert.equal(names.length, expectedGroupSizes[group]);
    for (const name of names) {
      assert(session.registered.some(tool => tool.name === name), `legacy ${group} tool is not registered: ${name}`);
      assert(request.declarationOrder.includes(name), `legacy ${group} tool is not declared: ${name}`);
    }
  }
}
function assertIsolatedConfig(config) {
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_FORGE_DATA_DIR']) {
    const value = config.fsState.env[key];
    assert(value, `missing isolated ${key}`);
    const relative = path.relative(config.runRoot, path.resolve(value));
    assert(relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)), `${key} escaped isolated run root: ${value}`);
  }
}
function configFileSnapshot(config) {
  const files = [
    path.join(config.fsState.agent, 'settings.json'),
    path.join(config.fsState.agent, 'forgeharness.json'),
    path.join(config.work, '.pi', 'settings.json'),
    path.join(config.work, '.pi', 'forgeharness.json'),
  ];
  return Object.fromEntries(files.map(file => {
    if (!existsSync(file)) return [path.relative(config.runRoot, file).replaceAll('\\\\', '/'), null];
    const content = readFileSync(file);
    return [path.relative(config.runRoot, file).replaceAll('\\\\', '/'), { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') }];
  }));
}
function assertConfigFilesUnchanged(before, after, label) {
  assert.deepEqual(after, before, `${label}: host or Forge settings were created, removed, or rewritten`);
}
function isolatedTreeSnapshot(root) {
  const rows = [];
  const walk = (dir, relative = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = path.join(dir, entry.name);
      const name = path.join(relative, entry.name).replaceAll('\\\\', '/');
      if (entry.isDirectory()) walk(child, name);
      else if (entry.isFile()) {
        const content = readFileSync(child);
        rows.push({ path: name, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') });
      } else rows.push({ path: name, kind: 'non-regular' });
    }
  };
  if (existsSync(root)) walk(root);
  return rows;
}
function makeRun(root, name, script, extraArgs = [], { mode = 'baseline' } = {}) {
  const runRoot = path.join(root, name);
  const work = path.join(runRoot, 'work');
  mkdirSync(work, { recursive: true });
  const fsState = createIsolatedEnv(runRoot, {
    extra: {
      OFFLINE_CONTEXT_MODE: mode,
      OFFLINE_SCRIPT_FILE: path.join(runRoot, 'script.json'),
      OFFLINE_PROVIDER_LOG: path.join(runRoot, 'provider.jsonl'),
      OFFLINE_PROBE_LOG: path.join(runRoot, 'probe.jsonl'),
    },
  });
  writeFileSync(path.join(runRoot, 'script.json'), JSON.stringify(script));
  const config = { runRoot, work, fsState, args: [] };
  assertIsolatedConfig(config);
  const args = [
    '--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-context-loading', '--model', 'script',
    '--extension', driver, '--extension', forgeExtension,
    ...extraArgs,
  ];
  return { runRoot, work, fsState, args };
}
async function prompt(proc, id, message) {
  const start = proc.records.length;
  proc.send({ id, type: 'prompt', message });
  const response = await proc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `response ${id}`);
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await proc.waitRecordFrom(start, event => event.type === 'agent_settled', `settled ${id}`);
}
async function withPi(config, label, callback) {
  const proc = spawnPiRpc({ pi: defaultPi, args: config.args, cwd: config.work, env: config.fsState.env, label,
    onEvent(event) {
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        const confirmed = config.expectedConfirmation?.test(event.title) === true;
        config.expectedConfirmation = undefined;
        proc.respond(event, { confirmed });
      }
    },
  });
  try {
    await callback(proc);
    assert.equal(proc.extensionErrors().length, 0, `${label} extension errors: ${JSON.stringify(proc.extensionErrors())}`);
    assertZeroRealTokens(proc.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message));
  } finally { assert.equal(await proc.stop(), 0, `${label} Pi exit`); }
}
async function versionsFor(root) {
  const isolated = createIsolatedEnv(path.join(root, 'version-check'));
  const checked = checkVersions(defaultPi, isolated.env, path.join(root, 'coverage'));
  return { hostVersion: checked.hostVersion, localSdkVersion: checked.localSdkVersion };
}

export async function runBaseline(root, { verifyBaseline = true, saveMissingBaseline = true } = {}) {
  const config = makeRun(root, 'baseline', [{ text: 'baseline captured' }]);
  const versions = await versionsFor(root);
  const settingsBefore = configFileSnapshot(config);
  await withPi(config, 'context-loading-baseline', async proc => {
    await prompt(proc, 'baseline', baselineInput);
  });
  const settingsAfter = configFileSnapshot(config);
  assertConfigFilesUnchanged(settingsBefore, settingsAfter, 'baseline mode');
  const sessions = readJsonl(path.join(config.runRoot, 'probe.jsonl'));
  const requests = readJsonl(path.join(config.runRoot, 'provider.jsonl'));
  assert.equal(requests.length, 1, `expected one baseline request; got ${requests.length}`);
  const session = getSessionLog(sessions, 'session-start');
  const rawRequest = requests[0];
  const request = rawRequest;
  assertDefaultClosed(session, request);
  const networkEvents = assertLoopbackOnly(config.fsState.networkLog);
  const artifact = buildArtifact({
    versions, session, request, input: baselineInput, networkEvents,
    configRoots: ['agent', 'sessions', 'forge', 'tmp'].map(part => path.join('<isolated>', part)),
  });
  assert.deepEqual(networkEvents, [], 'baseline made a network attempt');
  assert.equal(session.mode, 'baseline');
  assert.equal(session.registered.filter(tool => groupNames.has(tool.name)).length, groupNames.size);
  assert.deepEqual(request.declarationOrder.filter(name => groupNames.has(name)).sort(), [...groupNames].sort());
  assert(request.roleNames.length > 0, `no effective roles found in first model-visible Agent declaration; Agent=${request.declarationOrder.includes('Agent')}; names=${JSON.stringify(request.declarationOrder)}; description=${JSON.stringify(request.declarations.find(tool => tool.name === 'Agent')?.description ?? null)}`);
  assert.equal(artifact.toolContracts.plan_write.parameters.type, 'object');
  if (verifyBaseline && existsSync(baselinePath)) compareStableArtifact(JSON.parse(readFileSync(baselinePath, 'utf8')), artifact);
  else if (!existsSync(baselinePath) && saveMissingBaseline) writeFileSync(baselinePath, `${JSON.stringify(artifact, null, 2)}\n`);
  return { artifact, requestCount: requests.length, networkEvents };
}

async function runCompareScenario(root, name, { selected = false } = {}) {
  const config = makeRun(root, name, [
    { text: 'ordinary first-turn response' },
    { call: { name: 'forge_prepare', args: { groups: ['plan', 'goal'] } } },
    { text: 'The optional preparation entry is unavailable in this build.' },
    { call: { name: 'plan_tick', args: { object: 'context-loading-no-such-workflow', task: 1 } } },
    { text: 'The invalid workflow request was refused without side effects.' },
    { text: 'ordinary unrelated response after a failed workflow request' },
  ], selected ? ['--exclude-tools', 'tool_search'] : []);
  const preferencePath = path.join(config.fsState.agent, 'forgeharness.json');
  if (selected) writeFileSync(preferencePath, `${JSON.stringify({ progressiveToolDisclosure: true }, null, 2)}\n`);
  const settingsBefore = configFileSnapshot(config);
  await withPi(config, `context-loading-${name}`, async proc => {
    await prompt(proc, `${name}-ordinary-first`, 'Check the ordinary request path without preparing workflows.');
    await prompt(proc, `${name}-optional-preparation`, 'Prepare Plan and Goal for a future request if supported.');
    await prompt(proc, `${name}-failed-history`, 'CONTEXT_LOADING_FAILED_HISTORY_SENTINEL: try to tick a nonexistent workflow once.');
    await prompt(proc, `${name}-unrelated-after-failure`, 'This is unrelated; answer without workflow help or repair history.');
    const ended = proc.records.filter(event => event.type === 'tool_execution_end');
    const prepare = ended.filter(event => event.toolName === 'forge_prepare');
    const failedWorkflow = ended.filter(event => event.toolName === 'plan_tick');
    assert.equal(prepare.length, 1, `${name}: expected exactly one unsupported preparation refusal: ${JSON.stringify(prepare)}`);
    assert.equal(prepare[0].isError, true, `${name}: unsupported preparation must be refused`);
    assert.match(prepare[0].result?.content?.map(item => item.text ?? '').join(' ') ?? '', /Tool forge_prepare not found/);
    assert.equal(failedWorkflow.length, 1, `${name}: expected one failed fixture workflow call: ${JSON.stringify(failedWorkflow)}`);
    assert.equal(failedWorkflow[0].isError, true, `${name}: nonexistent workflow operation must fail before side effects`);
    assert.match(failedWorkflow[0].result?.content?.map(item => item.text ?? '').join(' ') ?? '', /workflow not bound to session/);
    assert.equal(proc.records.filter(event => event.type === 'agent_settled').length, 4, `${name}: prompt unexpectedly caused an extra wake/settle`);
  });
  const settingsAfter = configFileSnapshot(config);
  assertConfigFilesUnchanged(settingsBefore, settingsAfter, `${name} compare scenario`);
  const sessions = readJsonl(path.join(config.runRoot, 'probe.jsonl'));
  const requests = readJsonl(path.join(config.runRoot, 'provider.jsonl'));
  assert.equal(requests.length, 6, `${name}: scripted provider requests differ from the expected 1+2+2+1 turns`);
  const session = getSessionLog(sessions, 'session-start');
  assert.equal(session.mode, 'baseline', `${name}: scenario must keep the standard probe extension behavior`);
  assertDefaultClosed(session, requests[0]);
  const networkEvents = assertLoopbackOnly(config.fsState.networkLog);
  assert.deepEqual(networkEvents, [], `${name}: unexpected network activity`);
  const versions = await versionsFor(config.runRoot);
  const artifact = buildArtifact({
    versions, session, request: requests[0], input: baselineInput, networkEvents,
    configRoots: ['agent', 'sessions', 'forge', 'tmp'].map(part => path.join('<isolated>', part)),
  });
  return {
    artifact,
    requests,
    prompts: 4,
    failedWorkflowCalls: 1,
    unsupportedPrepareCalls: 1,
    networkEvents,
    settingsBefore,
    settingsAfter,
    progressiveToolDisclosureSelected: selected,
    selectedPreferenceBytes: selected ? readFileSync(preferencePath, 'utf8').length : 0,
  };
}

async function runUnsupportedDirectCall(root) {
  const config = makeRun(root, 'default-closed', [
    { call: { name: 'forge_prepare', args: { groups: ['plan'] } } },
    { text: 'optional workflow preparation is unavailable in this build' },
  ]);
  const settingsBefore = configFileSnapshot(config);
  let processEvents = [];
  await withPi(config, 'context-loading-default-closed', async proc => {
    await prompt(proc, 'ordinary-request', 'Check the ordinary request path without preparing workflows.');
    processEvents = proc.records.slice();
  });
  const settingsAfter = configFileSnapshot(config);
  assertConfigFilesUnchanged(settingsBefore, settingsAfter, 'default-closed request');
  const sessions = readJsonl(path.join(config.runRoot, 'probe.jsonl'));
  const requests = readJsonl(path.join(config.runRoot, 'provider.jsonl'));
  const session = getSessionLog(sessions, 'session-start');
  assert.equal(requests.length, 2, `unsupported direct preparation must not cause an implicit retry beyond its refusal response: ${requests.length}`);
  assert.deepEqual(requests[1].activeAtProvider, requests[0].activeAtProvider, 'unsupported preparation changed active tools');
  assert.deepEqual(requests[1].declarationOrder, requests[0].declarationOrder, 'unsupported preparation changed declarations');
  assertDefaultClosed(session, requests[0]);
  const unsupported = processEvents.filter(event => event.type === 'tool_execution_end' && event.toolName === 'forge_prepare');
  assert.equal(unsupported.length, 1, `default-closed forge_prepare should produce one refusal result: ${JSON.stringify(unsupported)}`);
  assert.equal(unsupported[0].isError, true, `missing forge_prepare must be refused, not executed: ${JSON.stringify(unsupported[0])}`);
  const refusalText = unsupported[0].result?.content?.map(item => item.text ?? '').join(' ') ?? '';
  assert.match(refusalText, /Tool forge_prepare not found/, `unexpected missing-tool refusal: ${JSON.stringify(unsupported[0])}`);
  const networkEvents = assertLoopbackOnly(config.fsState.networkLog);
  assert.deepEqual(networkEvents, []);
  return { requests: requests.length, toolNames: requests[0].declarationOrder, settingsFiles: settingsAfter, networkEvents, prepareToolRegistered: session.registered.some(tool => tool.name === 'forge_prepare'), defaultRequestCount: requests.length };
}

async function runProbe(root) {
  const directCall = await runUnsupportedDirectCall(root);
  const exclusion = makeRun(root, 'explicit-exclusion', [
    { call: { name: 'plan_write', args: { object: 'excluded-plan', plan: { goal: 'fixture', context: 'fixture', approach: 'fixture', tasks: ['verify'], risks: 'none', acceptance: ['verify'] } } } },
    { call: { name: 'goal_write', args: { object: 'excluded-goal', maxTurns: 1 } } },
    { text: 'excluded workflow tools were refused' },
  ], ['--exclude-tools', 'plan_write,goal_write'], { mode: 'probe' });
  const exclusionSettingsBefore = configFileSnapshot(exclusion);
  let exclusionEvents = [];
  await withPi(exclusion, 'context-loading-explicit-exclusion', async proc => {
    await prompt(proc, 'exclude', 'Check explicitly excluded workflow declarations.');
    exclusionEvents = proc.records.slice();
  });
  assertConfigFilesUnchanged(exclusionSettingsBefore, configFileSnapshot(exclusion), 'explicit exclusion probe');
  const exclusionRows = readJsonl(path.join(exclusion.runRoot, 'probe.jsonl'));
  const excludedRequests = readJsonl(path.join(exclusion.runRoot, 'provider.jsonl'));
  const excludedStart = getSessionLog(exclusionRows, 'session-start');
  assert(!excludedStart.active.includes('plan_write') && !excludedStart.active.includes('goal_write'));
  assert(!excludedStart.registered.some(tool => ['plan_write', 'goal_write'].includes(tool.name)));
  assert.equal(excludedRequests.length, 3, `excluded direct calls should not cause implicit retry loops: ${excludedRequests.length}`);
  assert.deepEqual(excludedRequests[1].activeAtProvider, excludedRequests[0].activeAtProvider);
  assert.deepEqual(excludedRequests[2].activeAtProvider, excludedRequests[0].activeAtProvider);
  for (const name of ['plan_write', 'goal_write']) {
    const refusals = exclusionEvents.filter(event => event.type === 'tool_execution_end' && event.toolName === name);
    assert.equal(refusals.length, 1, `explicitly excluded ${name} should produce one refusal: ${JSON.stringify(refusals)}`);
    assert.equal(refusals[0].isError, true, `explicitly excluded ${name} must not execute: ${JSON.stringify(refusals[0])}`);
    const text = refusals[0].result?.content?.map(item => item.text ?? '').join(' ') ?? '';
    assert.match(text, new RegExp(`Tool ${name} not found`), `unexpected refusal for excluded ${name}: ${JSON.stringify(refusals[0])}`);
  }
  const exclusionNetwork = assertLoopbackOnly(exclusion.fsState.networkLog);
  assert.deepEqual(exclusionNetwork, []);

  const scenarios = [
    { call: { name: 'context_loading_probe', args: { action: 'hide' } } }, { text: 'hidden declaration turn complete' },
    { call: { name: 'context_loading_probe', args: { action: 'unhide' } } }, { text: 'restored declaration turn complete' },
    { call: { name: 'context_loading_external_disable', args: {} } }, { text: 'external disable turn complete' },
    { call: { name: 'context_loading_probe', args: { action: 'release-pending' } } }, { text: 'late namespace registration complete' },
    { call: { name: 'context_loading_external_disable', args: {} } }, { text: 'repeated external disable turn complete' },
    { call: { name: 'goal_write', args: { object: 'workflow-side-effect', maxTurns: 1 } } },
    { text: 'workflow was explicitly invoked once' },
  ];
  const controllerExtension = path.join(here, 'context-loading-controller.mjs');
  const history = makeRun(root, 'history-and-loadout', scenarios, ['--extension', controllerExtension], { mode: 'probe' });
  const historySettingsBefore = configFileSnapshot(history);
  let historyEvents = [];
  await withPi(history, 'context-loading-history-and-loadout', async proc => {
    await prompt(proc, 'hide-and-restore', 'Exercise declaration projection with an inert fixture.');
    await prompt(proc, 'unhide', 'Restore the declaration projection.');
    await prompt(proc, 'external-disable', 'A distinct extension applies an explicit loadout removal.');
    await prompt(proc, 'release-pending', 'Register the isolated pending namespace fixture.');
    await prompt(proc, 'external-disable-again', 'Repeat the distinct extension removal after the group is already inactive.');
    await prompt(proc, 'workflow-direct', 'Invoke the direct workflow tool once for the side-effect counter.');
    historyEvents = proc.records.slice();
  });
  assertConfigFilesUnchanged(historySettingsBefore, configFileSnapshot(history), 'loadout probe');
  const historyRows = readJsonl(path.join(history.runRoot, 'probe.jsonl'));
  const historyRecords = historyEvents;
  const requests = readJsonl(path.join(history.runRoot, 'provider.jsonl'));
  assert.equal(requests.length, 12, `probe should use twelve scripted provider turns including one direct legacy action, got ${requests.length}`);
  const initial = requests[0];
  const hidden = requests[1];
  const restored = requests[3];
  const beforeRemove = requests[4];
  const afterRemove = requests[5];
  const afterPending = requests[7];
  const beforeRepeatedRemove = requests[8];
  const afterRepeatedRemove = requests[9];
  const beforeDirectWorkflow = requests[10];
  const afterDirectWorkflow = requests[11];
  assert(initial.declarationOrder.includes('plan_write'));
  assert(!hidden.declarationOrder.includes('plan_write'), 'hiddenDeclarations did not hide declaration in the real Pi request');
  assert(restored.declarationOrder.includes('plan_write'), 'turn-time unhide did not restore the declaration');
  const initialSystem = initial.messages.filter(message => message.role === 'system');
  const hiddenSystem = hidden.messages.filter(message => message.role === 'system');
  const prefixDiff = firstDifferenceUtf8(initialSystem, hiddenSystem);
  assert(prefixDiff.commonPrefixBytes < prefixDiff.leftBytes, 'hiddenDeclarations unexpectedly preserved the complete prior system-message sequence');
  assert(beforeRemove.activeAtProvider.includes('plan_write'));
  assert(!afterRemove.activeAtProvider.includes('plan_write'), 'distinct extension did not remove plan_write from the active loadout');
  assert(afterRemove.allToolNamesAtProvider.includes('plan_write'), 'removed tool should remain registered but not active');
  assert(afterPending.allToolNamesAtProvider.includes('mcp__context_loading_fixture__reader'), 'pending fixture tool was not late-registered');
  assert(!afterPending.declarationOrder.includes('mcp__context_loading_fixture__reader'), 'defaultActive:false pending fixture became model-visible');
  assert(!beforeRepeatedRemove.activeAtProvider.includes('plan_write') && !afterRepeatedRemove.activeAtProvider.includes('plan_write'), 'repeated external disable reactivated a previously removed tool');
  assert.deepEqual(afterRepeatedRemove.activeAtProvider, beforeRepeatedRemove.activeAtProvider, 'repeated external disable changed an already-disabled loadout');
  assert.equal(beforeDirectWorkflow.activeAtProvider.filter(name => name === 'goal_write').length, 1);
  assert.equal(afterDirectWorkflow.activeAtProvider.filter(name => name === 'goal_write').length, 1);
  const actions = historyRows.filter(row => row.event === 'probe-action');
  const externalDisable = historyRows.find(row => row.event === 'external-disable');
  const repeatedDisable = historyRows.filter(row => row.event === 'external-disable')[1];
  assert(externalDisable && externalDisable.beforeActive.includes('plan_write') && !externalDisable.afterActive.includes('plan_write'));
  assert(externalDisable.afterRegistered.includes('plan_write'));
  assert(repeatedDisable && !repeatedDisable.beforeActive.includes('plan_write') && !repeatedDisable.afterActive.includes('plan_write'));
  assert.deepEqual(repeatedDisable.beforeActive, repeatedDisable.afterActive, 'repeated removal should make no set change');
  const release = actions.find(row => row.action === 'release-pending');
  assert(release && release.afterRegistered.includes('mcp__context_loading_fixture__reader'));
  assert(!release.afterActive.includes('mcp__context_loading_fixture__reader'));
  const toolExecutions = historyRecords.filter(row => row.type === 'tool_execution_end');
  const directGoalWrites = toolExecutions.filter(row => row.toolName === 'goal_write');
  assert.equal(directGoalWrites.length, 1, `direct goal_write should run exactly once; observed ${directGoalWrites.length}`);
  assert.equal(directGoalWrites[0].isError, false, `direct goal_write failed: ${JSON.stringify(directGoalWrites[0])}`);
  assert.deepEqual(assertLoopbackOnly(history.fsState.networkLog), []);
  return {
    nativeDiscovery: await runDiscovery(root),
    searchSelection: await selectionMatrix(root),
    defaultClosed: directCall,
    directCall: { legacyGoalWriteCalls: directGoalWrites.length, legacyGoalWriteIsError: directGoalWrites[0].isError, requestsAfterCall: afterDirectWorkflow.turn },
    exclusion: { active: excludedStart.active, registered: excludedStart.registered.map(tool => tool.name), requests: excludedRequests.length, networkEvents: exclusionNetwork },
    activation: { activeAtFirstRequest: initial.activeAtProvider, registeredAtFirstRequest: initial.allToolNamesAtProvider },
    pendingNamespace: {
      before: getSessionLog(historyRows, 'session-start').pendingNamespaces,
      after: release.pendingNamespaces,
      lateToolRegistered: release.afterRegistered.includes('mcp__context_loading_fixture__reader'),
      lateToolActivated: release.afterActive.includes('mcp__context_loading_fixture__reader'),
      limitation: 'public Pi pending-namespace API fixture; no external MCP process/server was contacted',
    },
    externalDisable: {
      beforeActive: externalDisable.beforeActive,
      afterActive: externalDisable.afterActive,
      remainsRegistered: externalDisable.afterRegistered.includes('plan_write'),
      repeatedBeforeActive: repeatedDisable.beforeActive,
      repeatedAfterActive: repeatedDisable.afterActive,
      repeatedNoop: JSON.stringify(repeatedDisable.beforeActive) === JSON.stringify(repeatedDisable.afterActive),
      source: 'separate extension controller calling Pi public setActiveTools API',
    },
    hiddenDeclarations: {
      initialHasPlanWrite: initial.declarationOrder.includes('plan_write'),
      hiddenRequestHasPlanWrite: hidden.declarationOrder.includes('plan_write'),
      restoredRequestHasPlanWrite: restored.declarationOrder.includes('plan_write'),
      historicalSystemPrefixDiff: prefixDiff,
      safeForStablePrefix: prefixDiff.commonPrefixBytes === prefixDiff.leftBytes && prefixDiff.leftBytes === prefixDiff.rightBytes,
      initialSystemMessages: initialSystem,
      hiddenSystemMessages: hiddenSystem,
    },
    providerRequests: requests.length,
    probeActions: actions,
  };
}

async function permissionMatrix(root) {
  const { DatabaseSync } = await import('node:sqlite');
  const config = makeRun(root, 'permission-plan', [], ['--extension', 'builtin:tool-search']);
  const session = 'context-loading-permission';
  config.args.splice(config.args.indexOf('--no-session'), 1, '--session-id', session);
  const preference = { progressiveToolDisclosure: true };
  writeFileSync(path.join(config.fsState.agent, 'forgeharness.json'), JSON.stringify(preference));
  const before = configFileSnapshot(config);
  const calls = [{ call: { name: 'tool_search', args: { query: 'crew_begin' } } },
    { call: { name: 'plan_help' } }, { text: 'done' }];
  const report = [];
  async function command(proc, id, message, title) {
    config.expectedConfirmation = title;
    proc.send({ type: 'prompt', id, message });
    const response = await proc.waitResponse(id);
    assert(response.success, response.error);
    assert.equal(config.expectedConfirmation, undefined, `missing ${message} confirmation`);
  }
  for (const stage of ['enter', 'restored', 'corrupt', 'exit']) {
    if (stage === 'corrupt') {
      const db = new DatabaseSync(path.join(config.fsState.env.PI_FORGE_DATA_DIR, 'ledger.sqlite'));
      try {
        assert.equal(db.prepare("UPDATE session_modes SET mode='invalid' WHERE session_id=?").run(session).changes, 1);
      } finally { db.close(); }
    }
    writeFileSync(config.fsState.env.OFFLINE_SCRIPT_FILE, JSON.stringify(calls));
    await withPi(config, stage, async proc => {
      if (stage === 'enter') await command(proc, 'enter', '/plan new fixture-plan', /Enter Plan Mode/);
      if (stage === 'exit') {
        await command(proc, 'repair', '/plan exit', /Repair explicit session mode/);
        await command(proc, 'again', '/plan new fixture-again', /Enter Plan Mode/);
        await command(proc, 'exit', '/plan exit', /Exit Plan Mode/);
      }
      await prompt(proc, `check-${stage}`, `Inspect permitted controls: ${stage}`);
      const ended = proc.records.filter(e => e.type === 'tool_execution_end');
      assert.deepEqual(ended.map(e => e.toolName), ['tool_search', 'plan_help']);
      assert.equal(ended[0].isError, stage !== 'exit', stage);
      if (stage !== 'exit') assert.match(ended[0].result.content[0].text, stage === 'corrupt' ? /corrupt/i : /plan mode/i);
      else assert(ended[0].result.details.loaded.includes('crew_begin'));
      assert.equal(ended[1].isError, false);
      const rows = readJsonl(config.fsState.env.OFFLINE_PROVIDER_LOG).slice(-3);
      assert(rows[0].declarationOrder.includes('plan_help'));
      if (stage === 'enter' || stage === 'restored') assert(rows[0].declarationOrder.includes('plan_exit'));
      assert(!rows[0].declarationOrder.includes('crew_begin'));
      report.push({ stage, tools: rows[0].declarationOrder, blocked: ended[0].isError });
    });
  }
  assertConfigFilesUnchanged(before, configFileSnapshot(config), 'plan controls');
  assert.deepEqual(assertLoopbackOnly(config.fsState.networkLog), []);
  for (const mode of ['readOnly', 'indirect']) {
    const script = mode === 'readOnly' ? calls : [{ call: { name: 'plan_fixture_bridge' } }, { text: 'done' }];
    const fx = makeRun(root, `permission-${mode}`, script, ['--extension', 'builtin:tool-search'], { mode });
    writeFileSync(path.join(fx.fsState.agent, 'forgeharness.json'), JSON.stringify({ ...preference,
      ...(mode === 'readOnly' ? { permission: { version: 2, global: 'readOnly' } } : {}) }));
    await withPi(fx, mode, async proc => {
      await prompt(proc, mode, 'Inspect permitted calls');
      const rows = readJsonl(fx.fsState.env.OFFLINE_PROVIDER_LOG);
      assert.equal(rows.length, script.length);
      assert.deepEqual(rows[0].declarationOrder, rows.at(-1).declarationOrder);
      const ended = proc.records.filter(e => e.type === 'tool_execution_end' && !e.parentToolCallId);
      if (mode === 'readOnly') {
        assert(rows[0].declarationOrder.includes('plan_help'));
        assert.deepEqual(ended.map(e => [e.toolName, e.isError]), [['tool_search', true], ['plan_help', false]]);
        assert.match(ended[0].result.content[0].text, /readOnly/i);
      } else {
        assert(rows[0].declarationOrder.includes('plan_fixture_bridge'));
        assert(!rows[0].declarationOrder.includes('plan_help'));
        const bridge = ended.find(e => e.toolName === 'plan_fixture_bridge');
        assert.deepEqual(bridge?.result.details, { searchDenied: true, helpDenied: false });
      }
      report.push({ stage: mode, tools: rows[0].declarationOrder });
    });
    assert.deepEqual(assertLoopbackOnly(fx.fsState.networkLog), []);
  }
  return report;
}

async function selectionMatrix(root) {
  const report = [];
  for (const [name, args, search, deferred, defaultTools] of [
    ['settings-negative', [], false, false, ['-tool_search']],
    ['settings-positive', [], true, true, ['+tool_search']],
    ['settings-plain', [], false, false, ['read']],
    ['settings-override', ['--tools', '+tool_search'], true, true, ['-tool_search']],
    ['positive', ['--tools', '+tool_search'], true, true],
    ['override', ['--tools', '-tool_search,+tool_search'], true, true],
    ['deny-final', ['--tools', '+tool_search,-tool_search'], false, false],
    ['negative', ['--tools', '-tool_search'], false, false],
    ['excluded', ['--exclude-tools', 'tool_search'], false, false],
    ['allowlist', ['--tools', 'read,plan_help'], false, false],
    ['revoked', ['--tools', '+tool_search', '--exclude-tools', 'plan_help'], true, true],
  ]) {
    const script = name === 'revoked' ? [
      { call: { name: 'tool_search', args: { query: 'plan_help' } } },
      { call: { name: 'plan_help' } }, { text: 'done' },
    ] : [{ text: 'done' }];
    const config = makeRun(root, `selection-${name}`, script, ['--extension', 'builtin:tool-search', ...args]);
    if (defaultTools) writeFileSync(path.join(config.fsState.agent, 'settings.json'), JSON.stringify({ defaultTools }));
    writeFileSync(path.join(config.fsState.agent, 'forgeharness.json'), JSON.stringify({ progressiveToolDisclosure: true }));
    const before = configFileSnapshot(config);
    await withPi(config, name, async proc => {
      await prompt(proc, name, 'Check availability');
      if (name === 'revoked') {
        const ended = proc.records.filter(e => e.type === 'tool_execution_end');
        assert.deepEqual(ended.map(e => e.toolName), ['tool_search', 'plan_help']);
        assert.equal(ended[0].isError, false);
        assert(!ended[0].result.details.loaded.includes('plan_help'));
        assert.equal(ended[1].isError, true);
        assert.match(ended[1].result.content[0].text, /not found/i);
      }
    });
    const rows = readJsonl(path.join(config.runRoot, 'provider.jsonl'));
    assert.equal(rows.length, script.length);
    const [first] = rows;
    assert.equal(first.declarationOrder.includes('tool_search'), search, name);
    const allowed = name === 'allowlist' ? ['plan_help'] : [...groupNames].filter(n => name !== 'revoked' || n !== 'plan_help');
    assert.deepEqual(first.allToolNamesAtProvider.filter(n => groupNames.has(n)).sort(), allowed.sort(), name);
    assert.deepEqual(first.declarationOrder.filter(n => groupNames.has(n)).sort(), deferred ? [] : allowed, name);
    if (name === 'revoked') assert(rows.every(r => !r.declarationOrder.includes('plan_help')));
    assertConfigFilesUnchanged(before, configFileSnapshot(config), name);
    assert.deepEqual(assertLoopbackOnly(config.fsState.networkLog), []);
    report.push({ name, search, deferred, requests: rows.length, declarations: first.declarationOrder });
  }
  return report;
}

async function businessState(config) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(config.fsState.env.PI_FORGE_DATA_DIR, 'ledger.sqlite'), { readOnly: true });
  try {
    return Object.fromEntries(['attempts', 'wakes', 'workflows', 'workflow_admissions', 'decisions',
      'supervised_bindings', 'dynamic_roots', 'session_modes'].map(table => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
  } finally { db.close(); }
}

async function runDiscovery(root) {
  // Pi ranks inactive candidates only. Repeating a query may append new
  // matches, but must never duplicate or reorder declarations already seen.
  const combined = { name: 'tool_search', args: { query: 'crew_begin goal_check', limit: 64 } };
  const actions = [combined, combined, { name: 'tool_search', args: { query: 'plan_help plan_list' } },
    { name: 'plan_help' }, { name: 'plan_list' },
    { name: 'tool_search', args: { query: [...groupNames].join(' '), limit: 64 } }];
  const script = [{ text: 'ordinary response' }, ...actions.map(call => ({ call })), { text: 'done' }];
  const config = makeRun(root, 'compare-effective', script, [
    '--extension', 'builtin:tool-search',
  ]);
  writeFileSync(path.join(config.fsState.agent, 'forgeharness.json'), JSON.stringify({ progressiveToolDisclosure: true }));
  const before = configFileSnapshot(config);
  let ended;
  await withPi(config, 'native-discovery', async proc => {
    await prompt(proc, 'ordinary', 'Hello');
    const work = isolatedTreeSnapshot(config.work);
    const business = await businessState(config);
    await prompt(proc, 'discover', 'Look up Crew and Goal, then show Plan help and list workflows.');
    assert.deepEqual(isolatedTreeSnapshot(config.work), work, 'discovery wrote project data');
    assert.deepEqual(await businessState(config), business, 'discovery changed workflow, permission or supervision state');
    ended = proc.records.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(ended.map(e => e.toolName), actions.map(a => a.name));
    for (const e of ended) assert.equal(e.isError, false, JSON.stringify(e.result));
    assert(!proc.records.some(e => e.type === 'extension_ui_request' && e.method === 'confirm'));
    assert.deepEqual(JSON.parse(ended[4].result.content[0].text), [], 'unexpected workflow objects');
    assert.match(ended[3].result.content[0].text, /Plan/);
  });
  assertConfigFilesUnchanged(before, configFileSnapshot(config), 'native-discovery');
  const networkEvents = assertLoopbackOnly(config.fsState.networkLog);
  assert.deepEqual(networkEvents, []);
  const rows = readJsonl(path.join(config.runRoot, 'provider.jsonl'));
  const start = getSessionLog(readJsonl(path.join(config.runRoot, 'probe.jsonl')), 'session-start');
  const namespaces = {};
  for (const [group, names] of Object.entries(expectedGroups)) {
    for (const name of names) {
      const def = start.registered.find(t => t.name === name);
      assert.equal(def?.exposure, 'deferred', name);
      assert.equal(def.namespace?.name, `forge_${group}`, name);
      namespaces[group] ??= def.namespace;
      assert.deepEqual(def.namespace, namespaces[group], name);
    }
  }
  assert.equal(new Set(Object.values(namespaces).map(ns => ns.name)).size, 5);
  assert.equal(start.registered.find(t => t.name === 'tool_search')?.exposure, 'model-only');
  assert.equal(start.registered.find(t => t.name === 'tool_search')?.source, 'builtin');
  assert.equal(rows.length, script.length);
  const initial = rows[0].declarationOrder;
  // The observer runs before Forge's session_start handlers. Todo registers
  // after disclosure; runCompare also checks this late tool against closed mode.
  assert(!start.registered.some(t => t.name === 'todo'));
  assert.deepEqual(initial, [...start.active, 'tool_search', 'todo'], 'expected only native search followed by late Todo registration');
  assert(initial.includes('tool_search') && initial.includes('Agent'));
  assert.deepEqual(initial.filter(n => groupNames.has(n)), []);
  assert.deepEqual(rows[1].declarations, rows[0].declarations);
  const additions = ended.map(e => e.toolName === 'tool_search' ? e.result.details.loaded : []);
  const loaded = additions.filter((_, i) => ended[i].toolName === 'tool_search');
  assert(loaded[0].includes('crew_begin') && loaded[0].includes('goal_check'));
  assert(loaded[1].every(name => !loaded[0].includes(name)), 'duplicate discovery');
  assert(loaded[2].includes('plan_help') && loaded[2].includes('plan_list'));
  assert(loaded[2].length <= 8);
  for (const [i, row] of rows.entries()) {
    const expected = [...initial, ...additions.slice(0, Math.max(0, i - 1)).flat()];
    assert.deepEqual(row.declarationOrder, expected, `next declarations at ${i}`);
    assert.equal(new Set(expected).size, expected.length);
    assert.deepEqual(row.activeAtProvider.filter(n => groupNames.has(n)), expected.filter(n => groupNames.has(n)));
    assert(!row.allToolNamesAtProvider.includes('forge_prepare'));
  }
  assert.deepEqual(rows[3].declarations.slice(0, rows[2].declarations.length), rows[2].declarations);
  assert.deepEqual(loaded.flat().sort(), [...groupNames].sort(), 'full 39-tool discovery');
  return { versions: await versionsFor(config.runRoot), exitCode: 0, namespaces, loaded, networkEvents, providerRequests: rows.length, explicitPrompts: 2,
    discoveryRounds: ended.filter(e => e.toolName === 'tool_search').length,
    requests: rows.map(({ system, declarationOrder, declarationUtf8Bytes, messages }, i) => {
      const previous = rows[i - 1]?.messages;
      const prefix = previous && firstDifferenceUtf8(previous, messages.slice(0, previous.length));
      return { system, declarationOrder, declarationUtf8Bytes, historyPrefix: prefix && { ...prefix,
        firstDifferenceByte: prefix.commonPrefixBytes === prefix.leftBytes && prefix.leftBytes === prefix.rightBytes ? null : prefix.commonPrefixBytes } };
    }), actualTokenAndCacheReadings: 'not measured; normalized local request history only' };
}

async function runCompare(root) {
  assert(existsSync(baselinePath), `protected same-version baseline is missing: ${baselinePath}`);
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.schema, 'pi-forge-context-loading-baseline/v1');
  const { artifact: current } = await runBaseline(root, { verifyBaseline: false, saveMissingBaseline: false });
  const closedScenario = await runCompareScenario(root, 'compare-disabled');
  const selectedScenario = await runCompareScenario(root, 'compare-fallback', { selected: true });
  const { compareContextLoading } = await import(pathToFileURL(path.join(here, 'context-loading-compare.mjs')).href);
  const comparison = compareContextLoading({ baseline, current, closedScenario, selectedScenario });
  const effective = await runDiscovery(root);
  assert.deepEqual(effective.requests[0].declarationOrder.filter(n => n !== 'tool_search'),
    closedScenario.requests[0].declarationOrder.filter(n => !groupNames.has(n)), 'non-workflow surface changed');
  return { ...comparison, effective, selection: await selectionMatrix(root), permissions: await permissionMatrix(root), effectiveProgressiveDisclosureVerified: true };
}

async function runExternalMode(command) {
  const modulePath = path.join(here, `context-${command}.mjs`);
  const module = await import(pathToFileURL(modulePath).href);
  assert.equal(typeof module.run, 'function', `${path.basename(modulePath)} must export async run()`);
  return await module.run();
}

async function main() {
  const command = process.argv[2];
  assert(['baseline', 'probe', 'compare', 'recovery', 'worker'].includes(command),
    'usage: node tests/offline/context-loading.mjs baseline|probe|compare|recovery|worker');
  if (command === 'recovery' || command === 'worker') {
    const result = await runExternalMode(command);
    console.log(JSON.stringify({ mode: command, ...result }, null, 2));
    return;
  }
  const root = mkdtempSync(path.join(offlineDir, '.context-loading-'));
  try {
    const result = command === 'baseline'
      ? await runBaseline(root)
      : command === 'probe'
        ? await runProbe(root)
        : await runCompare(root);
    console.log(JSON.stringify({ mode: command, savedBaseline: command === 'baseline' ? baselinePath : undefined, ...result }, null, 2));
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
