import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import xterm from '@xterm/headless';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const self = fileURLToPath(import.meta.url);
const nativeSearchExtension = path.join(repo, 'node_modules/@earendil-works/pi-coding-agent/dist/extensions/tool-search/index.js');
const forgeExtension = path.join(repo, 'src/index.ts');
const WORKFLOW_TOOLS = [
  'plan_write', 'plan_help', 'plan_list', 'plan_show', 'plan_new', 'plan_enter', 'plan_edit', 'plan_exit',
  'plan_approve', 'plan_approve_run', 'plan_run', 'plan_pause', 'plan_resume', 'plan_stop', 'plan_handoff',
  'plan_tick', 'plan_close', 'plan_reopen', 'plan_discard',
  'goal_write', 'goal_approve', 'goal_check', 'goal_pause', 'goal_resume', 'goal_discard', 'goal_complete',
  'goal_attach', 'goal_detach',
  'dynamic_prepare', 'dynamic_template', 'dynamic_status', 'dynamic_respond', 'dynamic_eval',
  'crew_begin', 'crew_close', 'swarm_status', 'swarm_begin', 'swarm_close', 'swarm_update',
];
const SEARCH_SKILL_NAME = 'context-recovery-fixture';
const SEARCH_SKILL_DESCRIPTION = 'Isolated fixture skill used to verify native skill discovery remains unchanged.';
const RESPONSE_TEXT = 'CONTEXT_RECOVERY_FIXTURE_RESPONSE';

function appendJsonl(file, value) {
  writeFileSync(file, `${readText(file)}${JSON.stringify(value)}\n`);
}
function readText(file) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return '';
}
function currentDeclarations(messages) {
  const declarations = new Map();
  for (const message of messages ?? []) {
    if (message.role !== 'system') continue;
    const added = message.toolsAdded ?? [];
    const removed = message.toolsRemoved ?? [];
    for (const tool of removed) declarations.delete(typeof tool === 'string' ? tool : tool.name);
    for (const tool of added) declarations.set(tool.name, tool);
  }
  return [...declarations.values()];
}
function flattenSystem(messages) {
  return (messages ?? []).filter(message => message.role === 'system').map(message => ({
    content: message.content ?? '',
    sections: message.sections ?? {},
  }));
}
function allSystemText(messages) {
  return flattenSystem(messages).map(message => `${typeof message.content === 'string' ? message.content : JSON.stringify(message.content)}\n${JSON.stringify(message.sections)}`).join('\n');
}
function safeTool(tool) {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}
function globalPreference(agentDir) {
  try {
    const value = JSON.parse(readFileSync(path.join(agentDir, 'forgeharness.json'), 'utf8')).progressiveToolDisclosure;
    return typeof value === 'boolean' ? value : false;
  } catch { return false; }
}

// Loaded as an ordinary extension in isolated Pi. It provides deterministic
// zero-token replies, records actual request/loadout surfaces and exposes one
// test-only slash route to Pi's public tree-navigation API.
export default function contextRecoveryExtension(pi) {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const providerLog = process.env.OFFLINE_CONTEXT_RECOVERY_PROVIDER_LOG;
  const lifecycleLog = process.env.OFFLINE_CONTEXT_RECOVERY_LIFECYCLE_LOG;
  let requestIndex = 0;
  const skillCommands = () => pi.getCommands().filter(command => command.source === 'skill');
  pi.on('session_start', event => {
    appendJsonl(lifecycleLog, {
      event: 'session_start',
      reason: event.reason,
      selected: globalPreference(agentDir),
      active: pi.getActiveTools(),
      registered: pi.getAllTools().map(tool => tool.name),
      skillCommands: skillCommands(),
    });
  });
  pi.on('session_tree', event => {
    appendJsonl(lifecycleLog, {
      event: 'session_tree',
      selected: globalPreference(agentDir),
      leafId: event.newLeafId,
      active: pi.getActiveTools(),
    });
  });
  pi.registerCommand('context-recovery-tree', {
    description: 'Offline fixture: navigate the current Pi session tree to an existing entry id.',
    handler: async (args, ctx) => {
      const target = args.trim();
      if (!target) throw new Error('usage: /context-recovery-tree <entry-id>');
      const result = await ctx.navigateTree(target);
      appendJsonl(lifecycleLog, { event: 'tree-command', target, cancelled: result.cancelled });
    },
  });
  pi.registerProvider('offline-context-recovery', {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'fixture-only',
    api: 'offline-context-recovery-api',
    models: [{
      id: 'script', name: 'Context recovery fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 65536, maxTokens: 512,
    }],
    streamSimple(model, context) {
      const messages = context?.messages ?? [];
      const declarations = currentDeclarations(messages);
      const user = [...messages].reverse().find(message => message.role === 'user');
      const userText = textOf(user?.content);
      const hasCurrentPlanToolResult = messages.slice(messages.lastIndexOf(user) + 1)
        .some(message => message.role === 'toolResult' && message.toolName === 'plan_help');
      const request = {
        index: requestIndex++,
        selected: globalPreference(agentDir),
        skillCommands: skillCommands(),
        userText,
        contextUserTexts: messages.filter(message => message.role === 'user').map(message => textOf(message.content)),
        active: pi.getActiveTools(),
        registered: pi.getAllTools().map(tool => tool.name),
        declarations: declarations.map(safeTool),
        system: flattenSystem(messages),
        skillVisible: allSystemText(messages).includes(SEARCH_SKILL_NAME),
        historyHasRevokedPlanHelp: messages.some(message => message.role === 'system' &&
          (message.toolsAdded ?? []).some(tool => tool.name === 'plan_help')),
      };
      appendJsonl(providerLog, request);

      const shouldCallPlanHelp = ['RECOVERY-HISTORICAL-PLAN', 'RECOVERY-REVOKED-ATTEMPT',
        'RECOVERY-CONTINUE', 'RECOVERY-REDISCOVER'].includes(userText.trim()) && !hasCurrentPlanToolResult;
      const searched = messages.slice(messages.lastIndexOf(user) + 1)
        .some(m => m.role === 'toolResult' && m.toolName === 'tool_search');
      const call = !shouldCallPlanHelp ? undefined : !searched && !request.active.includes('plan_help')
        ? { name: 'tool_search', args: { query: 'plan_help', limit: 1 } } : { name: 'plan_help', args: {} };
      let resolveResult;
      let wake;
      let ended = false;
      const queue = [];
      const result = new Promise(resolve => { resolveResult = resolve; });
      const stream = {
        push(event) { queue.push(event); wake?.(); wake = undefined; },
        end(message) { ended = true; resolveResult(message); wake?.(); wake = undefined; },
        result() { return result; },
        async *[Symbol.asyncIterator]() {
          while (!ended || queue.length) {
            if (queue.length) yield queue.shift();
            else await new Promise(resolve => { wake = resolve; });
          }
        },
      };
      const message = {
        role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'pending', timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: 'start', partial: message });
        if (call) {
          const toolCall = { type: 'toolCall', id: `context-recovery-${request.index}`, name: call.name, arguments: call.args };
          message.content.push(toolCall);
          message.stopReason = 'toolUse';
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
        } else {
          message.content.push({ type: 'text', text: RESPONSE_TEXT });
          message.stopReason = 'stop';
          stream.push({ type: 'text_start', contentIndex: 0, partial: message });
          stream.push({ type: 'text_delta', contentIndex: 0, delta: RESPONSE_TEXT, partial: message });
          stream.push({ type: 'text_end', contentIndex: 0, content: RESPONSE_TEXT, partial: message });
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
        stream.end(message);
      });
      return stream;
    },
  });
}

function fixture(root, name, { preference = false, globalPreferenceValue, omitGlobalPreference = false } = {}) {
  const runRoot = path.join(root, name);
  const work = path.join(runRoot, 'work');
  const skillDir = path.join(runRoot, 'skill', SEARCH_SKILL_NAME);
  mkdirSync(work, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  const state = createIsolatedEnv(runRoot, {
    extra: {
      OFFLINE_CONTEXT_RECOVERY_PROVIDER_LOG: path.join(runRoot, 'provider.jsonl'),
      OFFLINE_CONTEXT_RECOVERY_LIFECYCLE_LOG: path.join(runRoot, 'lifecycle.jsonl'),
    },
  });
  const globalFile = path.join(state.agent, 'forgeharness.json');
  const projectDir = path.join(work, '.pi');
  mkdirSync(projectDir, { recursive: true });
  const projectFile = path.join(projectDir, 'forgeharness.json');
  writeFileSync(globalFile, JSON.stringify({ ...(!omitGlobalPreference ? { progressiveToolDisclosure: globalPreferenceValue === undefined ? preference : globalPreferenceValue } : {}), fixtureSentinel: 'preserve-global' }, null, 2));
  const hostSettingsFile = path.join(state.agent, 'settings.json');
  writeFileSync(hostSettingsFile, JSON.stringify({ defaultTools: ['read', 'bash', 'edit', 'write', 'tool_search'], compaction: { keepRecentTokens: 1 }, lastChangelogVersion: '1.10.0' }, null, 2));
  const skillFile = path.join(skillDir, 'SKILL.md');
  writeFileSync(projectFile, JSON.stringify({ progressiveToolDisclosure: !preference, fixtureSentinel: 'never-write-project' }, null, 2));
  writeFileSync(skillFile, `---\nname: ${SEARCH_SKILL_NAME}\ndescription: ${SEARCH_SKILL_DESCRIPTION}\ndisable-model-invocation: true\n---\n\nThis fixture skill must remain available regardless of Forge preference.\n`);
  return {
    runRoot, work, skillDir, state, env: state.env, agentDir: state.agent,
    globalFile, hostSettingsFile, projectFile, skillFile,
    providerLog: state.env.OFFLINE_CONTEXT_RECOVERY_PROVIDER_LOG,
    lifecycleLog: state.env.OFFLINE_CONTEXT_RECOVERY_LIFECYCLE_LOG,
    projectBytes: readFileSync(projectFile),
    hostSettingsBytes: readFileSync(hostSettingsFile),
    skillBytes: readFileSync(skillFile),
  };
}
function commonArgs(fx, { mode, sessionId, includeForge = true, search = 'enabled', persistent = false, extraArgs = [] } = {}) {
  const args = [
    ...(mode === 'interactive' ? [] : ['--mode', mode]),
    ...(persistent ? ['--session-id', sessionId] : ['--no-session']),
    '--offline', '--approve', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files',
    // Pi restores transcript tools only with the default loadout. The isolated
    // settings.json explicitly includes tool_search for the recovery sequence.
    ...(search === 'host-default' ? [] : ['--no-builtin-tools']),
    '--provider', 'offline-context-recovery', '--model', 'script',
    ...(includeForge ? ['--extension', forgeExtension] : []),
    '--extension', self,
    ...(!includeForge ? ['--extension', nativeSearchExtension] : []),
    '--skill', fx.skillDir,
    ...extraArgs,
  ];
  if (search === 'enabled') args.push('--tools', '+tool_search');
  else if (search === 'disabled') args.push('--exclude-tools', 'tool_search');
  else if (search !== 'host-default') throw new Error(`unknown search fixture mode: ${search}`);
  return args;
}
async function waitUntil(predicate, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${description}`);
}
function assertIsolated(fx) {
  for (const [name, value] of Object.entries({
    HOME: fx.env.HOME, USERPROFILE: fx.env.USERPROFILE, APPDATA: fx.env.APPDATA,
    LOCALAPPDATA: fx.env.LOCALAPPDATA, XDG_CONFIG_HOME: fx.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: fx.env.XDG_DATA_HOME, XDG_STATE_HOME: fx.env.XDG_STATE_HOME,
    XDG_CACHE_HOME: fx.env.XDG_CACHE_HOME, PI_CODING_AGENT_DIR: fx.env.PI_CODING_AGENT_DIR,
    PI_CODING_AGENT_SESSION_DIR: fx.env.PI_CODING_AGENT_SESSION_DIR, PI_FORGE_DATA_DIR: fx.env.PI_FORGE_DATA_DIR,
  })) {
    assert(value, `missing isolated ${name}`);
    const relative = path.relative(fx.runRoot, path.resolve(value));
    assert(relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)), `${name} escaped isolated run: ${value}`);
  }
}
function assertSkillInRequest(request, label) {
  const command = request.skillCommands?.find(item => item.name === `skill:${SEARCH_SKILL_NAME}`);
  assert(command, `${label}: Pi's native skill command was missing: ${JSON.stringify(request.skillCommands)}`);
  assert.equal(command.description, SEARCH_SKILL_DESCRIPTION, `${label}: native skill description changed`);
  // Pi lists skill commands in its native slash-command registry and loads the
  // body on explicit invocation; descriptions need not be injected as system text.
  assert.equal(request.skillVisible, false, `${label}: disabled-for-model-invocation skill unexpectedly entered the model prompt`);
}
function assertWorkflowSurface(active, registered, label, deferred = false, restored = []) {
  for (const name of WORKFLOW_TOOLS) {
    assert.equal(active.includes(name), !deferred || restored.includes(name), `${label}: unexpected workflow exposure: ${name}`);
    assert(registered.includes(name), `${label}: expected original workflow tool registered: ${name}`);
  }
  assert(!active.includes('forge_prepare'), `${label}: unsupported preparation must not become active`);
  assert(!registered.includes('forge_prepare'), `${label}: unsupported preparation must not be registered`);
}
function assertZeroUsage(proc, label) {
  assertZeroRealTokens(proc.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message));
  assert.equal(proc.extensionErrors().length, 0, `${label}: extension errors ${JSON.stringify(proc.extensionErrors())}`);
}
async function rpc(proc, type, data = {}, { settled = type === 'prompt', success = true, timeout = 30000 } = {}) {
  const start = proc.records.length;
  const id = `context-recovery-${randomUUID()}`;
  proc.send({ id, type, ...data });
  const response = await proc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `${type} response`, { timeout });
  if (success) assert.equal(response.success, true, `${type}: ${JSON.stringify(response)}`);
  // RPC acknowledges preflight, not tool completion. Slash commands are handled
  // by the extension without running an agent turn.
  if (settled && response.success && !data.message.startsWith('/')) {
    const end = await proc.waitRecordFrom(start, event => event.type === 'agent_settled', `${data.message} settled`, { timeout });
    assert.equal(end.aborted, false, `${data.message} aborted`);
  }
  return response;
}
async function rpcPrompt(proc, message) {
  return rpc(proc, 'prompt', { message }, { settled: true });
}
async function withRpc(fx, label, options, callback) {
  const previousStarts = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start').length;
  const proc = spawnPiRpc({
    pi: defaultPi,
    args: commonArgs(fx, { mode: 'rpc', ...options }),
    cwd: fx.work,
    env: fx.env,
    label,
  });
  try {
    await waitUntil(() => readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start').length > previousStarts, `${label} session_start`);
    await callback(proc);
    assertZeroUsage(proc, label);
  } catch (error) {
    error.message += `\n${label} recent RPC records: ${JSON.stringify(proc.records.slice(-35))}\n${label} stderr: ${proc.stderr()}`;
    throw error;
  } finally {
    await proc.stop();
  }
}
async function waitProviderCount(fx, count, label) {
  return waitUntil(() => {
    const rows = readJsonl(fx.providerLog);
    return rows.length >= count ? rows : undefined;
  }, `${label} provider requests`);
}
function assertNoNetwork(fx, label) {
  const events = assertLoopbackOnly(fx.state.networkLog);
  assert.deepEqual(events, [], `${label}: network guard recorded an outbound or loopback attempt`);
  return events;
}
function checkProjectUnchanged(fx, label) {
  assert(readFileSync(fx.projectFile).equals(fx.projectBytes), `${label}: project Forge file was changed`);
  const currentHostSettings = readFileSync(fx.hostSettingsFile);
  assert(currentHostSettings.equals(fx.hostSettingsBytes), `${label}: Pi host settings were changed from ${fx.hostSettingsBytes.toString('utf8')} to ${currentHostSettings.toString('utf8')}`);
  assert(readFileSync(fx.skillFile).equals(fx.skillBytes), `${label}: native Skill fixture was changed`);
}
function entriesFor(proc) {
  return rpc(proc, 'get_entries').then(response => response.data);
}
function systemEntryWithPlanHelp(entries) {
  return entries.entries.find(entry => entry.type === 'message' && entry.message?.role === 'system' &&
    (entry.message.toolsAdded ?? []).some(tool => tool.name === 'plan_help'));
}
function textEntries(entries) {
  return entries.entries.filter(entry => entry.type === 'message' && entry.message?.role === 'user')
    .map(entry => ({ id: entry.id, text: textOf(entry.message.content) }));
}
function assertLatestDeclaration(request, expectedActive, label) {
  assert.deepEqual(request.active, expectedActive, `${label}: active Pi tool order changed`);
  assert.deepEqual(request.declarations.map(tool => tool.name), expectedActive.filter(name =>
    request.declarations.some(tool => tool.name === name)), `${label}: tool declaration order inconsistent with loadout`);
}

function makeTui(fx, label) {
  const { Terminal } = xterm;
  // Match tui-pipe.cjs: Pi positions the overview near the bottom of the viewport.
  const term = new Terminal({ cols: 120, rows: 160, allowProposedApi: true });
  const args = commonArgs(fx, { mode: 'interactive', search: 'enabled' });
  const quoted = [defaultPi, ...args].map(value => `"${String(value).replaceAll('"', '""')}"`).join(' ');
  const tuiEnv = {
    ...fx.env,
    NODE_OPTIONS: `${fx.env.NODE_OPTIONS} --require="${path.join(offlineDir, 'tui-pipe.cjs').replaceAll('\\', '/')}"`,
  };
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd: fx.work, env: tuiEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
  });
  let raw = '';
  let stderr = '';
  let closed = false;
  let exitCode;
  child.stdout.on('data', chunk => { const value = chunk.toString(); raw += value; term.write(value); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  child.on('error', error => { stderr += String(error); closed = true; });
  child.on('exit', code => { closed = true; exitCode = code; });

  const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  async function screen() {
    await delay(35);
    return new Promise(resolve => term.write('', () => {
      const buffer = term.buffer.active;
      const lines = [];
      for (let index = 0; index < term.rows; index++) {
        lines.push((buffer.getLine(buffer.baseY + index)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      }
      resolve(lines.join('\n'));
    }));
  }
  async function waitFor(predicate, description, timeout = 25000) {
    const deadline = Date.now() + timeout;
    let last = '';
    while (Date.now() < deadline) {
      last = await screen();
      if (typeof predicate === 'string' ? last.includes(predicate) : predicate(last)) return last;
      if (closed) throw new Error(`${label}: Pi exited (${exitCode}) waiting for ${description}\n${stderr}\n${last}`);
      await delay(40);
    }
    throw new Error(`${label}: timed out waiting for ${description}\n${last}\nstderr=${stderr}`);
  }
  async function send(input) {
    if (closed) throw new Error(`${label}: cannot send after Pi exit`);
    child.stdin.write(input);
    await delay(110);
  }
  async function pickOption(substring, description, max = 36) {
    for (let count = 0; count <= max; count++) {
      const current = await screen();
      if (current.split('\n').some(line => /^\s*→\s/.test(line) && line.includes(substring))) {
        await send('\r');
        return current;
      }
      await send('\u001b[B');
    }
    throw new Error(`${label}: could not select ${description} (${substring})\n${await screen()}`);
  }
  async function stop() {
    if (!closed) {
      try { child.stdin.write('\u0004'); } catch { /* process may already be exiting */ }
      const deadline = Date.now() + 10000;
      while (!closed && Date.now() < deadline) await delay(50);
    }
    if (!closed && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      const deadline = Date.now() + 2000;
      while (!closed && Date.now() < deadline) await delay(25);
    }
    try { term.dispose(); } catch { /* terminal already disposed */ }
    return exitCode;
  }
  return { child, raw: () => raw, stderr: () => stderr, screen, waitFor, send, pickOption, stop };
}

async function runTuiPreference(fx) {
  const tui = makeTui(fx, 'context-recovery-tui');
  try {
    await tui.waitFor(text => text.includes('Pi can explain its own features'), 'Pi TUI startup screen');
    await tui.send('RECOVERY-TUI-BEFORE-SETTING\r');
    await tui.waitFor(RESPONSE_TEXT, 'first scripted TUI response');
    const beforeRows = readJsonl(fx.providerLog);
    assert.equal(beforeRows.length, 1, 'TUI initial prompt should cause exactly one request');
    const before = beforeRows[0];
    assertWorkflowSurface(before.active, before.registered, 'TUI before toggle');
    assert(before.active.includes('tool_search'), 'TUI fixture must start with native Pi tool_search enabled');
    assertSkillInRequest(before, 'TUI before toggle');

    await tui.send('/agents');
    await tui.waitFor(text => text.includes('→ agents') && text.includes('Manage agents'), '/agents completion entry');
    await tui.send(' ');
    await tui.send('\r');
    await tui.waitFor(text => text.includes('Settings & schedules') && text.includes('Top widget'), '/agents overview');
    await tui.pickOption('Settings & schedules', 'Settings & schedules category');
    await tui.waitFor(text => text.includes('Settings & schedules') && text.includes('Schedules') && text.includes('Back'), 'settings and schedules category');
    await tui.pickOption('Settings', 'Settings entry');
    await tui.waitFor(text => text.includes('Permissions & desktop') && text.includes('General (global)'), 'settings categories');
    await tui.pickOption('Permissions & desktop', 'permissions and desktop category');
    const initialPreferencePage = await tui.waitFor(text => text.includes('Computer use') && text.includes('Progressive workflow disclosure'), 'progressive preference menu');
    assert.match(initialPreferencePage, /Progressive workflow disclosure[^\n]*preference off/i, 'TUI did not show the default-off preference');
    await tui.pickOption('Progressive workflow disclosure', 'turn on workflow disclosure preference');
    const changedPreferencePage = await tui.waitFor(text => text.includes('preference on') && text.includes('session: off'), 'saved preference for a future session');
    assert.match(changedPreferencePage, /session: off[^\n]*preference on/i, 'TUI must distinguish the saved value from effective Pi behavior');
    const persistedSettingPath = path.join(fx.agentDir, 'forgeharness.json');
    const temporarySettingFiles = readdirSync(fx.agentDir).filter(name => name.endsWith('.tmp') || name.endsWith('.bak'));
    assert.deepEqual(temporarySettingFiles, [], 'successful preference save left a temporary or backup artifact');
    assert.equal(path.resolve(persistedSettingPath), path.resolve(fx.globalFile), 'the selected preference must be written only to Forge global settings');

    const persisted = readJson(fx.globalFile);
    assert.deepEqual(persisted, { progressiveToolDisclosure: true, fixtureSentinel: 'preserve-global' }, 'TUI toggle must patch only the isolated global Forge key');
    checkProjectUnchanged(fx, 'TUI global preference toggle');
    await tui.send('\u001b');
    await tui.waitFor(text => text.includes('Settings') && text.includes('General (global)'), 'return to settings categories');
    await tui.send('\u001b');
    await tui.waitFor(text => text.includes('Settings & schedules') && text.includes('Schedules') && text.includes('Back'), 'return from settings category');
    await tui.send('\u001b');
    await tui.waitFor(text => text.includes('Runs') && text.includes('Top widget') && !text.includes('Schedules'), 'return to Pi Forge menu');
    await tui.send('\u001b');
    await tui.waitFor(text => !text.includes('Pi Forge · work'), 'close /agents menu');

    const reloadStartsBefore = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start').length;
    await tui.send('/reload');
    await tui.waitFor(text => text.includes('→ reload') && text.includes('Reload keybindings, extensions'), '/reload completion');
    await tui.send('\r');
    await tui.waitFor(() => {
      const starts = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start');
      return starts.length > reloadStartsBefore && starts.at(-1)?.reason === 'reload' ? starts.at(-1) : undefined;
    }, 'Pi extension reload session_start');
    const reloadStart = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start').at(-1);
    assert.equal(reloadStart.selected, true, 'a real /reload should read the newly persisted preference for a replacement session');
    assertWorkflowSurface(reloadStart.active, reloadStart.registered, 'TUI /reload');
    assert(reloadStart.active.includes('tool_search'), '/reload must leave Pi native search enabled');
    checkProjectUnchanged(fx, 'Pi extension reload');
    assert.deepEqual(JSON.parse(readFileSync(fx.globalFile, 'utf8')), {
      progressiveToolDisclosure: true,
      fixtureSentinel: 'preserve-global',
    }, '/reload must not mutate the preference or unrelated Forge global settings');

    await tui.send('/plan');
    await tui.waitFor(text => text.includes('→ plan') && text.includes('Inspect and control plan workflows'), 'Plan slash completion');
    await tui.send(' help');
    await tui.send('\r');
    await tui.waitFor(text => text.includes('Plan control:'), 'Plan slash command completion');
    await tui.send('\u001b');
    await tui.send('RECOVERY-TUI-AFTER-SETTING\r');
    await tui.waitFor(() => readJsonl(fx.providerLog).length === 2, 'second scripted TUI provider request after preference change');
    const afterRows = readJsonl(fx.providerLog);
    assert.equal(afterRows.length, 2, `TUI should have exactly two provider calls around the menu toggle; a native /reload may refresh the session snapshot without a provider call; got ${afterRows.length}`);
    const after = afterRows[1];
    assert.equal(after.selected, true, 'provider-side observation must see the newly persisted global selection');
    assert.deepEqual(after.active, before.active, 'changing the Forge setting must not hot-switch the current Pi loadout');
    assert.deepEqual(after.declarations, before.declarations, 'changing the Forge setting must not hot-switch model declarations');
    assert.deepEqual(after.system, before.system, 'setting toggle must not rewrite current system/skill context');
    assertSkillInRequest(after, 'TUI after toggle');
    const lifecycle = readJsonl(fx.lifecycleLog);
    const start = lifecycle.find(row => row.event === 'session_start');
    assert(start && start.selected === false, 'current TUI session should retain the initial preference snapshot');
    assert(start.active.includes('tool_search'), 'TUI native search should remain enabled');
    checkProjectUnchanged(fx, 'TUI completion');
    assert.deepEqual(JSON.parse(readFileSync(fx.globalFile, 'utf8')), {
      progressiveToolDisclosure: true,
      fixtureSentinel: 'preserve-global',
    }, 'TUI preference save must not mutate unrelated global settings');
    assertNoNetwork(fx, 'TUI');
    return {
      processExitCode: await tui.stop(),
      requests: afterRows.length,
      startedSelected: start.selected,
      persistedSelected: persisted.progressiveToolDisclosure,
      activeToolsUnchanged: true,
      declarationsUnchanged: true,
      nativeToolSearch: 'enabled and still active',
      nativeSkill: SEARCH_SKILL_NAME,
      providerTurns: afterRows.length,
    };
  } catch (error) {
    error.message += `\nTUI screen:\n${await tui.screen().catch(() => '')}\nTUI stderr:\n${tui.stderr()}\nTUI output tail:\n${tui.raw().slice(-12000)}`;
    throw error;
  } finally {
    await tui.stop();
  }
}

async function runSearchPreferenceMatrix(root) {
  const matrix = [];
  for (const preference of [false, true]) {
    for (const search of ['enabled', 'disabled']) {
      const fx = fixture(root, `matrix-${preference ? 'on' : 'off'}-${search}`, { preference });
      assertIsolated(fx);
      const sessionId = randomUUID();
      await withRpc(fx, `context-recovery-matrix-${preference}-${search}`, {
        sessionId, persistent: true, search,
      }, async proc => {
        const sessionStart = await waitUntil(() => readJsonl(fx.lifecycleLog).find(row => row.event === 'session_start'), 'matrix session_start');
        assert.equal(sessionStart.selected, preference, 'matrix: extension did not read the isolated Forge preference');
        assertWorkflowSurface(sessionStart.active, sessionStart.registered, `matrix preference=${preference} search=${search}`, preference && search === 'enabled');
        assert.equal(sessionStart.active.includes('tool_search'), search === 'enabled', 'native Pi search selection was not respected');
        await rpcPrompt(proc, `RECOVERY-MATRIX-${preference}-${search}`);
        const requests = await waitUntil(() => {
          const rows = readJsonl(fx.providerLog);
          return rows.length === 1 ? rows : undefined;
        }, 'matrix provider request');
        assert.equal(requests.length, 1, 'matrix request count');
        assert.equal(requests[0].selected, preference);
        assert.equal(requests[0].active.includes('tool_search'), search === 'enabled');
        assertWorkflowSurface(requests[0].active, requests[0].registered, 'matrix provider request', preference && search === 'enabled');
        assert.deepEqual(requests[0].declarations.map(t => t.name).filter(n => WORKFLOW_TOOLS.includes(n)),
          requests[0].active.filter(n => WORKFLOW_TOOLS.includes(n)));
        assertSkillInRequest(requests[0], 'matrix');
        assert.equal(requests[0].declarations.some(tool => tool.name === 'tool_search'), search === 'enabled');
        assert.deepEqual(readJson(fx.globalFile), { progressiveToolDisclosure: preference, fixtureSentinel: 'preserve-global' });
        checkProjectUnchanged(fx, 'search preference matrix');
        matrix.push({ preference, nativeSearch: search, activeToolCount: sessionStart.active.length, workflowTools: WORKFLOW_TOOLS.length, skillVisible: requests[0].skillVisible });
      });
      assertNoNetwork(fx, `matrix preference=${preference} search=${search}`);
    }
  }
  const byKey = new Map(matrix.map(row => [`${row.preference}:${row.nativeSearch}`, row]));
  for (const search of ['enabled', 'disabled']) {
    const off = readJsonl(path.join(root, `matrix-off-${search}`, 'lifecycle.jsonl')).find(row => row.event === 'session_start');
    const on = readJsonl(path.join(root, `matrix-on-${search}`, 'lifecycle.jsonl')).find(row => row.event === 'session_start');
    const workflowLoadout = row => row.active.filter(name => WORKFLOW_TOOLS.includes(name));
    assert.deepEqual(workflowLoadout(on), search === 'enabled' ? [] : workflowLoadout(off), `preference changed Forge tools while native search ${search}`);
    assert.equal(on.active.includes('tool_search'), off.active.includes('tool_search'), `preference changed native search ${search}`);
    assert(byKey.has(`false:${search}`) && byKey.has(`true:${search}`));
  }
  return matrix;
}

async function runPreferenceFallbacks(root) {
  const cases = [
    { name: 'missing-global-preference', fixtureOptions: { preference: false, omitGlobalPreference: true } },
    { name: 'invalid-global-preference', fixtureOptions: { preference: false, globalPreferenceValue: 'true' } },
  ];
  const results = [];
  for (const item of cases) {
    const fx = fixture(root, item.name, item.fixtureOptions);
    assertIsolated(fx);
    const globalBefore = readFileSync(fx.globalFile);
    await withRpc(fx, `context-recovery-${item.name}`, {
      sessionId: randomUUID(), persistent: false, search: 'enabled',
    }, async proc => {
      const starts = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start');
      const start = starts.at(-1);
      assert(start, `${item.name}: session_start not observed`);
      assert.equal(start.selected, false, `${item.name}: absent or invalid global selection must fail closed`);
      assertWorkflowSurface(start.active, start.registered, item.name);
      assert(start.active.includes('tool_search'), `${item.name}: host-native Pi search must stay enabled`);
      await rpcPrompt(proc, `RECOVERY-${item.name}`);
      const request = (await waitProviderCount(fx, 1, `${item.name} provider request`)).at(-1);
      assert.equal(request.selected, false, `${item.name}: invalid preference reached the session snapshot`);
      assertWorkflowSurface(request.active, request.registered, item.name);
      assertSkillInRequest(request, item.name);
      checkProjectUnchanged(fx, item.name);
      assert(readFileSync(fx.globalFile).equals(globalBefore), `${item.name}: fail-closed preference handling rewrote global settings`);
    });
    assertNoNetwork(fx, item.name);
    results.push({ name: item.name, selected: false, globalBytesUnchanged: true, projectBytesUnchanged: true });
  }
  return results;
}

async function runSessionRecovery(root) {
  const fx = fixture(root, 'persistent-recovery', { preference: true });
  assertIsolated(fx);
  const sessionId = randomUUID();
  let originalSystemEntry;
  let originalLeafId;
  let initialActive;
  let initialRequestCount;
  const firstRunProviderStart = 0;
  await withRpc(fx, 'context-recovery-session-first', {
    sessionId, persistent: true, search: 'host-default',
  }, async proc => {
    const start = await waitUntil(() => readJsonl(fx.lifecycleLog).find(row => row.event === 'session_start'), 'cold-start session_start');
    assert.equal(start.reason, 'startup');
    assert.equal(start.selected, true, 'cold start must read the saved Forge preference');
    assertWorkflowSurface(start.active, start.registered, 'cold-start Pi session', true);
    assert(start.active.includes('tool_search'), 'cold-start Pi native search is enabled in this fixture');
    initialActive = start.active;
    const commandResponse = await rpc(proc, 'get_commands');
    const commands = commandResponse.data.commands.map(command => command.name);
    for (const name of ['plan', 'goal', 'crew', 'swarm', 'context-recovery-tree']) assert(commands.includes(name), `missing slash command ${name}`);

    await rpcPrompt(proc, 'RECOVERY-HISTORICAL-PLAN');
    await waitProviderCount(fx, 1, 'historical plan prompt');
    await waitUntil(() => proc.records.some(event => event.type === 'tool_execution_end' && event.toolName === 'plan_help'), 'historical plan_help tool execution');
    const discovery = proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'tool_search');
    assert.equal(discovery.length, 1);
    assert.deepEqual(discovery[0].result.details.loaded, ['plan_help']);
    const toolCall = proc.records.filter(event => event.type === 'tool_execution_end' && event.toolName === 'plan_help');
    assert.equal(toolCall.length, 1, `historical workflow tool must run once: ${JSON.stringify(proc.records.filter(event => event.type.includes('tool') || event.type === 'response').map(event => ({ type: event.type, toolName: event.toolName, name: event.name, success: event.success, isError: event.isError })))}`);
    assert.equal(toolCall[0].isError, false, 'historical workflow tool should run while authorized');
    let entries = await entriesFor(proc);
    originalSystemEntry = systemEntryWithPlanHelp(entries);
    assert(originalSystemEntry, 'historical branch must retain its initial complete workflow declaration');
    assert(originalSystemEntry.message.toolsAdded.some(tool => tool.name === 'plan_help'));
    assert.equal(textEntries(entries).filter(row => row.text.includes('RECOVERY-HISTORICAL-PLAN')).length, 1);
    await rpcPrompt(proc, 'RECOVERY-OLD-BRANCH-ONLY');
    entries = await entriesFor(proc);
    originalLeafId = entries.leafId;
    assert(originalLeafId, 'original history branch must have a Pi leaf id');
    const originalHistoryUser = textEntries(entries).find(row => row.text.includes('RECOVERY-OLD-BRANCH-ONLY'));
    const initialTree = await rpc(proc, 'get_tree');
    assert(initialTree.data.tree.length > 0, 'real Pi tree should be observable before branch navigation');

    const beforeTreeCallCount = readJsonl(fx.providerLog).length;
    await rpcPrompt(proc, `/context-recovery-tree ${originalHistoryUser.id}`);
    const treeAfterNavigate = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_tree');
    assert(treeAfterNavigate.length >= 1, 'public ctx.navigateTree slash route did not produce Pi session_tree');
    await rpcPrompt(proc, 'RECOVERY-NEW-BRANCH');
    let branchEntries = await entriesFor(proc);
    const branchLeafId = branchEntries.leafId;
    assert(branchLeafId && branchLeafId !== originalLeafId, 'new user message should make a distinct Pi tree branch');
    const branchRequest = readJsonl(fx.providerLog).at(-1);
    assert(branchRequest.userText.includes('RECOVERY-NEW-BRANCH'), 'new branch prompt did not reach the real scripted Pi provider');
    assert(!branchRequest.userText.includes('RECOVERY-OLD-BRANCH-ONLY'), 'cut branch should not include the old branch leaf as current context');
    assert(branchRequest.declarations.some(tool => tool.name === 'plan_help'), 'ordinary tree navigation must retain original workflow declarations');
    const oldSystemOnBranch = systemEntryWithPlanHelp(branchEntries);
    assert.deepEqual(oldSystemOnBranch?.message, originalSystemEntry.message, 'creating a sibling branch rewrote the original full system declaration');

    await rpcPrompt(proc, `/context-recovery-tree ${originalLeafId}`);
    await rpcPrompt(proc, 'RECOVERY-RETURN-OLD-BRANCH');
    const returnedRequest = readJsonl(fx.providerLog).at(-1);
    assert(returnedRequest.userText.includes('RECOVERY-RETURN-OLD-BRANCH'));
    assert(!returnedRequest.userText.includes('RECOVERY-NEW-BRANCH'), 'Pi tree navigation back to old branch leaked sibling content');
    assert(returnedRequest.contextUserTexts.includes('RECOVERY-OLD-BRANCH-ONLY'), `Pi did not restore selected old branch history: ${JSON.stringify(returnedRequest.contextUserTexts)}`);
    entries = await entriesFor(proc);
    assert.deepEqual(systemEntryWithPlanHelp(entries)?.message, originalSystemEntry.message, 'returning to the old branch rewrote an existing system declaration');

    const compactionResponse = await rpc(proc, 'compact', { customInstructions: 'Keep only this isolated recovery fixture summary.' }, { settled: false, success: true, timeout: 45000 });
    assert.equal(compactionResponse.success, true, `manual real Pi compact did not complete: ${JSON.stringify(compactionResponse)}`);
    entries = await entriesFor(proc);
    assert(entries.entries.some(entry => entry.type === 'compaction'), 'real Pi compaction did not persist a compaction entry');
    assert.deepEqual(systemEntryWithPlanHelp(entries)?.message, originalSystemEntry.message, 'compaction rewrote the original full-history tool declaration');
    await rpcPrompt(proc, 'RECOVERY-CONTINUE');
    const continued = proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'plan_help');
    assert.equal(continued.length, 2);
    assert.equal(proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'tool_search').length, 1, 'compaction forced rediscovery');
    assert.equal(continued.at(-1).isError, false);
    assert(readJsonl(fx.providerLog).at(-1).declarations.some(t => t.name === 'plan_help'));
    initialRequestCount = readJsonl(fx.providerLog).length;
    assert(initialRequestCount > beforeTreeCallCount, 'expected actual scripted Pi provider calls for history and branch prompts');
    checkProjectUnchanged(fx, 'first persistent recovery session');
    assert.deepEqual(readJson(fx.globalFile), { progressiveToolDisclosure: true, fixtureSentinel: 'preserve-global' });
    assertNoNetwork(fx, 'first persistent recovery session');
    return { historyPlanCalls: toolCall.length, oldBranchLeafId: originalLeafId, newBranchLeafId: branchLeafId, compactionEntries: entries.entries.filter(entry => entry.type === 'compaction').length };
  });

  const providerCountBeforeRestart = readJsonl(fx.providerLog).length;
  await withRpc(fx, 'context-recovery-session-restart', {
    sessionId, persistent: true, search: 'host-default',
  }, async proc => {
    const starts = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start');
    const resumed = starts.at(-1);
    assert(resumed && ['resume', 'startup'].includes(resumed.reason), `Pi restart reason unexpected: ${JSON.stringify(resumed)}`);
    assert.equal(resumed.selected, true, 'restart must re-read the selected global Forge preference');
    assertWorkflowSurface(resumed.active, resumed.registered, 'restarted Pi session', true, ['plan_help']);
    // Pi replays transcript tools before the late Todo registration (see native discovery probe).
    assert.equal(initialActive.at(-1), 'todo', 'expected late Todo registration');
    assert.deepEqual(resumed.active, [...initialActive.slice(0, -1), 'plan_help', 'todo'], 'restart must restore only the discovered tool before Todo');
    assert.equal(resumed.active.includes('tool_search'), true, 'restart changed enabled native Pi search');
    const stateResponse = await rpc(proc, 'get_state');
    assert.equal(stateResponse.data.sessionId, sessionId, 'restart did not reopen the same Pi session');
    assert.equal(readJsonl(fx.providerLog).length, providerCountBeforeRestart, 'Pi startup silently replayed a historical model/tool call');
    const entries = await entriesFor(proc);
    assert(entries.entries.some(entry => entry.type === 'compaction'), 'restart lost the previous real Pi compaction');
    assert.deepEqual(systemEntryWithPlanHelp(entries)?.message, originalSystemEntry.message, 'restart rewrote the preserved historical system declaration');
    await rpcPrompt(proc, 'RECOVERY-AFTER-RESTART');
    const calls = proc.records.filter(event => event.type === 'tool_execution_end' && event.toolName === 'plan_help');
    assert.equal(calls.length, 0, 'restart must not re-execute the historical Plan help call');
    const request = readJsonl(fx.providerLog).at(-1);
    assert(request.userText.includes('RECOVERY-AFTER-RESTART'));
    assert(request.declarations.some(tool => tool.name === 'plan_help'), 'authorized discovery not restored');
    await rpcPrompt(proc, 'RECOVERY-REDISCOVER');
    const resumedCalls = proc.records.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(resumedCalls.map(e => e.toolName), ['plan_help']);
    assert.equal(resumedCalls[0].isError, false);
    assertSkillInRequest(request, 'restart recovery');
    checkProjectUnchanged(fx, 'Pi restart recovery');
    assertNoNetwork(fx, 'Pi restart recovery');
  });

  await withRpc(fx, 'context-recovery-revocation', {
    sessionId, persistent: true, search: 'host-default', extraArgs: ['--exclude-tools', 'plan_help'],
  }, async proc => {
    const start = readJsonl(fx.lifecycleLog).filter(row => row.event === 'session_start').at(-1);
    assert(start, 'revoked restart did not produce a Pi session_start observation');
    assert.equal(start.selected, true, 'revocation must not be confused with Forge preference being disabled');
    assert(!start.registered.includes('plan_help'), 'explicit Pi exclusion must remove the tool from the runtime registry');
    assert(!start.active.includes('plan_help'), 'explicit Pi exclusion must win over persisted full workflow history');
    assert(start.active.includes('tool_search'), 'revoking one workflow tool must not change native search');
    const countBefore = readJsonl(fx.providerLog).length;
    await rpcPrompt(proc, 'RECOVERY-REVOKED-ATTEMPT');
    const requestRows = await waitProviderCount(fx, countBefore + 1, 'revocation request');
    const requests = requestRows.slice(countBefore);
    assert(requests.length >= 1, 'revocation prompt did not reach the local scripted provider');
    assert(requests.every(request => !request.active.includes('plan_help')), 'the revoked tool was active for a provider request');
    assert(requests.every(request => !request.declarations.some(tool => tool.name === 'plan_help')), 'old transcript declaration overrode explicit revocation');
    assert(requests[0].historyHasRevokedPlanHelp, 'revocation request did not carry historical full workflow declarations');
    const refusals = proc.records.filter(event => event.type === 'tool_execution_end' && event.toolName === 'plan_help');
    const searches = proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'tool_search');
    assert.equal(searches.length, 1);
    assert(!searches[0].result.details.loaded.includes('plan_help'));
    assert.equal(refusals.length, 1);
    assert(refusals.every(event => event.isError), `a revoked tool executed successfully: ${JSON.stringify(refusals)}`);
    const attempt = textEntries(await entriesFor(proc)).find(row => row.text.includes('RECOVERY-REVOKED-ATTEMPT'));
    assert(attempt, 'revocation attempt user entry missing');
    const entries = await entriesFor(proc);
    assert.deepEqual(systemEntryWithPlanHelp(entries)?.message, originalSystemEntry.message, 'revocation rewrote historical full tool declarations');
    checkProjectUnchanged(fx, 'explicit Pi tool revocation');
    assertNoNetwork(fx, 'explicit Pi tool revocation');
  });

  return {
    preference: true,
    persistentSessionId: sessionId,
    requestsBeforeRestart: providerCountBeforeRestart,
    startupRequestsAfterRestart: 0,
    historicalSystemEntryPreserved: true,
    explicitRevocationDenied: true,
    nativeSearch: 'enabled and preserved through restart/revoke',
  };
}

async function runUnloadedForge(root) {
  const result = [];
  for (const search of ['enabled', 'disabled']) {
    const fx = fixture(root, `unloaded-${search}`, { preference: true });
    assertIsolated(fx);
    await withRpc(fx, `context-recovery-unloaded-${search}`, {
      sessionId: randomUUID(), persistent: true, includeForge: false, search,
    }, async proc => {
      const start = readJsonl(fx.lifecycleLog).find(row => row.event === 'session_start');
      assert(start, 'unloaded-host session_start not observed');
      assert.equal(start.selected, true, 'unloading Forge must not mutate its saved global preference');
      assert.equal(start.registered.includes('plan_help'), false, 'Forge workflow command tool survived without Forge extension');
      assert.equal(start.active.includes('plan_help'), false, 'unloaded Forge workflow remained active');
      assert.equal(start.active.includes('tool_search'), search === 'enabled', 'unloading Forge must preserve the explicit native-search fixture mode');
      await rpcPrompt(proc, `RECOVERY-UNLOADED-${search}`);
      const request = (await waitProviderCount(fx, 1, `unloaded host / ${search}`)).at(-1);
      assert(!request.registered.includes('plan_help'));
      assert.equal(request.active.includes('tool_search'), search === 'enabled');
      assertSkillInRequest(request, `unloaded Forge / ${search}`);
      assert.deepEqual(readJson(fx.globalFile), { progressiveToolDisclosure: true, fixtureSentinel: 'preserve-global' }, 'uninstall path should not rewrite global settings');
      checkProjectUnchanged(fx, `unloaded Forge / ${search}`);
      result.push({ nativeSearch: search, forgeWorkflowToolsAbsent: true, skillVisible: request.skillVisible });
    });
    assertNoNetwork(fx, `unloaded Forge / ${search}`);
  }
  return result;
}

export async function run() {
  const root = mkdtempSync(path.join(offlineDir, '.context-recovery-'));
  try {
    const initial = fixture(root, 'tui-toggle', { preference: false });
    assertIsolated(initial);
    const versions = checkVersions(defaultPi, initial.env, path.join(root, 'version-coverage'));
    const tui = await runTuiPreference(initial);
    assert.equal(tui.processExitCode, 0, 'real Pi TUI did not exit cleanly');
    const matrix = await runSearchPreferenceMatrix(root);
    const preferenceFallbacks = await runPreferenceFallbacks(root);
    const recovery = await runSessionRecovery(root);
    const unloaded = await runUnloadedForge(root);
    for (const name of ['tui-toggle', 'persistent-recovery', 'matrix-off-enabled', 'matrix-off-disabled', 'matrix-on-enabled', 'matrix-on-disabled', 'unloaded-enabled', 'unloaded-disabled']) {
      const fxRoot = path.join(root, name);
      const log = path.join(fxRoot, 'network.jsonl');
      assert.deepEqual(readJsonl(log), [], `${name}: network guard should have no attempts`);
    }
    console.log(JSON.stringify({
      mode: 'context-recovery',
      versions: { host: versions.hostVersion, localSdk: versions.localSdkVersion },
      isolation: 'Pi HOME/USERPROFILE, XDG, agent/session/Forge data, project fixture and skill fixture are inside one temporary run root',
      tui,
      nativeSearchPreferenceMatrix: matrix,
      preferenceFallbacks,
      sessionRecovery: recovery,
      unloadedForge: unloaded,
      zeroScriptTokens: true,
      zeroNetworkAttempts: true,
    }, null, 2));
    return { versions, tui, matrix, recovery, unloaded };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}
