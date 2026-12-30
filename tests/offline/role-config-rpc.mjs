import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import {
  defaultPi,
  offlineDir,
  spawnPiRpc,
  assertOverviewPayload,
} from './rpc-harness.mjs';

// Real Pi 1.10.0 offline RPC acceptance for the localized /agents roles UI and
// host-available model/thinking configuration:
// - bilingual overview/roles category/Back navigation and no removed entries;
// - non-empty Role Pool opens manual New role flow (scope + name cancel, zero writes);
// - Generate agent system goes from location straight to the description editor;
// - Background agent reporting exposes exactly smart/async/swarm (legacy group
//   displayed as smart) under the grouped settings menu and never ORCH;
// - a pre-seeded user role with an old fixed unavailable model opens in config;
// - model picker offers only host getAvailable() providers/models (no catalog-only
//   ghost), supports repair/switch/cancel, and Thinking offers only host-supported
//   levels (reasoner subset off/low/high; non-reasoning off only);
// - discarding a dirty draft writes zero role files; menu phase has zero provider
//   requests, zero network attempts, no dispatch, and no extension errors.

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'todo-provider.js');
const root = mkdtempSync(path.join(offlineDir, '.role-config-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const scriptFile = path.join(root, 'script.json');
const providerLog = path.join(root, 'provider.jsonl');
writeFileSync(scriptFile, JSON.stringify([{ text: 'unused fixture turn' }]));

const fsState = createIsolatedEnv(root, {
  extra: {
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_PROVIDER_LOG: providerLog,
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
  },
});
const env = fsState.env;
const agentDir = fsState.agent;
const globalAgentsDir = path.join(agentDir, 'agents');
mkdirSync(globalAgentsDir, { recursive: true });
writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
  providers: {
    'fixture-host': {
      baseUrl: 'http://127.0.0.1:1/v1',
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [
        {
          id: 'reasoner',
          name: 'Reasoner',
          reasoning: true,
          thinkingLevelMap: { minimal: null, medium: null, xhigh: null, max: null },
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 512,
        },
        {
          id: 'plain',
          name: 'Plain',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 512,
        },
      ],
    },
    'catalog-only': {
      baseUrl: 'http://127.0.0.1:1/v1',
      api: 'openai-completions',
      apiKey: '$PI_FORGE_UNSET_CATALOG_KEY',
      models: [{
        id: 'ghost',
        name: 'Ghost',
        reasoning: true,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 512,
      }],
    },
  },
}));

const legacyRolePath = path.join(globalAgentsDir, 'fixture-legacy.md');
const legacyRoleBytes = Buffer.from([
  '---',
  'name: fixture-legacy',
  'description: Legacy fixed-model fixture role',
  'model: legacy/provider-missing',
  'thinking: high',
  'tools: read',
  'extensions: false',
  'skills: false',
  '---',
  '',
  'Return the fixture role response.',
  '',
].join('\n'), 'utf8');
writeFileSync(legacyRolePath, legacyRoleBytes);
const globalCanonical = path.join(agentDir, 'forgeharness.json');

const versions = checkVersions(pi, env, path.join(root, 'coverage'));
const rpcArgs = [
  '--mode', 'rpc', '--offline', '--approve', '--no-session',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
  '--no-context-files', '--no-builtin-tools',
  '--provider', 'offline-script', '--model', 'script',
  '--extension', providerExtension, '--extension', extension,
];

function sha256(file) {
  return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
}
function snapshotTree(dir) {
  const map = new Map();
  if (!existsSync(dir)) return map;
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full).replaceAll('\\', '/');
      const st = statSync(full);
      if (st.isDirectory()) {
        map.set(`${rel}/`, 'dir');
        walk(full);
      } else {
        map.set(rel, `${st.size}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return map;
}
function diffMaps(before, after) {
  const beforeMap = before instanceof Map ? before : new Map(Object.entries(before));
  const afterMap = after instanceof Map ? after : new Map(Object.entries(after));
  const changes = [];
  for (const [key, value] of beforeMap) {
    if (!afterMap.has(key)) changes.push({ path: key, change: 'removed' });
    else if (afterMap.get(key) !== value) changes.push({ path: key, change: 'modified' });
  }
  for (const key of afterMap.keys()) {
    if (!beforeMap.has(key)) changes.push({ path: key, change: 'added' });
  }
  return changes;
}

const selects = [];
const editors = [];
const inputs = [];
function attachTracking(proc) {
  return async function nextSelect(description, predicate) {
    const event = await proc.waitUi('select');
    const item = {
      id: event.id,
      type: event.type,
      method: event.method,
      title: event.title,
      options: [...(event.options ?? [])],
    };
    selects.push(item);
    assert(event.id && typeof event.title === 'string' && Array.isArray(event.options), `${description}: malformed select ${JSON.stringify(event)}`);
    if (predicate) predicate(item);
    return item;
  };
}
function answer(proc, event, value) {
  assert(event.options.includes(value), `option ${JSON.stringify(value)} not in ${JSON.stringify(event.options)} for ${JSON.stringify(event.title)}`);
  proc.respond(event, { value });
}
function cancel(proc, event) {
  proc.respond(event, { cancelled: true });
}
async function finishCommand(proc, id) {
  const response = await proc.waitResponse(id);
  assert.equal(response.success, true, `${id} failed: ${JSON.stringify(response)}`);
  assert.equal(response.data?.disposition, 'handled', `${id} not handled as extension command: ${JSON.stringify(response)}`);
  return response;
}
function optionStarting(event, prefix) {
  const found = event.options.find(option => option.startsWith(prefix));
  assert(found, `no option starting ${JSON.stringify(prefix)} in ${JSON.stringify(event.options)}`);
  return found;
}
function optionContaining(event, needle) {
  const found = event.options.find(option => option.includes(needle));
  assert(found, `no option containing ${JSON.stringify(needle)} in ${JSON.stringify(event.options)}`);
  return found;
}
function assertConfigHeader(event, expectedLines) {
  assert(event.title.startsWith('Role configuration — fixture-legacy'), `unexpected config title: ${event.title}`);
  for (const line of expectedLines) {
    assert(event.title.includes(line), `config header missing ${JSON.stringify(line)}:\n${event.title}`);
  }
}

const ENGINE_OVERVIEW = ['Runs', 'Roles', 'Workflows', 'Settings & schedules', 'Health & diagnostics', 'Top widget'];
const CHINESE_OVERVIEW = ['运行管理', '角色', '工作流', '设置与定时任务', '健康检查与诊断', '顶部统计栏'];

const summary = {
  versions,
  entry: extension,
  modelsConfig: {
    availableProvider: 'fixture-host',
    availableModels: ['fixture-host/plain', 'fixture-host/reasoner'],
    catalogOnlyControl: 'catalog-only/ghost',
    reasonerThinkingMap: { minimal: null, medium: null, xhigh: null, max: null },
  },
  before: {
    role: sha256(legacyRolePath),
    globalCanonical: sha256(globalCanonical),
    workTree: Object.fromEntries(snapshotTree(work)),
    globalAgents: Object.fromEntries(snapshotTree(globalAgentsDir)),
  },
  flows: [],
};

let proc;
try {
  proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'role-config-rpc' });
  const nextSelect = attachTracking(proc);

  // ---- Commands: nine extension commands, no templates/duplicates ----
  proc.send({ id: 'commands', type: 'get_commands' });
  const commandsResp = await proc.waitResponse('commands');
  assert.equal(commandsResp.success, true, JSON.stringify(commandsResp));
  const extensionCommands = commandsResp.data.commands.filter(command => command.source === 'extension');
  const commandNames = extensionCommands.map(command => command.name).sort();
  const expectedCommands = ['plan', 'goal', 'crew', 'swarm', 'dynamic', 'workflow', 'agents', 'agent', 'hooks', 'forge', 'todos'];
  assert.deepEqual(commandNames, [...expectedCommands].sort(), `extension commands mismatch: ${JSON.stringify(commandNames)}`);
  for (const command of extensionCommands) {
    assert.equal(path.resolve(command.sourceInfo?.path ?? '').toLowerCase(), extension.toLowerCase(), `command ${command.name} source ${command.sourceInfo?.path}`);
  }
  summary.commands = commandNames;

  // ---- Prompt A: English overview/Roles/Settings, switch to Chinese, Chinese Roles, JOIN 3 ----
  proc.send({ id: 'pA', type: 'prompt', message: '/agents' });
  let overview = await nextSelect('pA english overview', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ENGINE_OVERVIEW);
  });
  answer(proc, overview, 'Roles');
  let category = await nextSelect('pA english roles category', item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
    assert.deepEqual(item.options, ['Role Pool (view, edit, create)', 'Generate agent system…', 'Back']);
    assert(!item.options.some(option => /template|orch/i.test(option)), JSON.stringify(item.options));
  });
  answer(proc, category, 'Back');
  overview = await nextSelect('pA english overview after roles back', item => assertOverviewPayload(item));
  answer(proc, overview, 'Settings & schedules');
  category = await nextSelect('pA settings category', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
    assert(!item.options.some(option => /template|orch/i.test(option)), JSON.stringify(item.options));
  });
  answer(proc, category, 'Settings');
  let settings = await nextSelect('pA settings categories', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, [
      'General (global)',
      'Permissions & access control (session / trusted project / global)',
      'Concurrency control (session / trusted project / global)',
      'Context compaction (global)',
      'Subagent runs (project)',
      'Interface & display (project)',
      'Advanced (project)',
    ]);
  });
  answer(proc, settings, 'General (global)');
  let language = await nextSelect('pA language menu', item => {
    assert.equal(item.title, 'Language (current: English) · global');
    assert.deepEqual(item.options, ['English', '中文']);
  });
  answer(proc, language, '中文');
  settings = await nextSelect('pA chinese settings categories after language', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, [
      '通用（全局）',
      '权限与访问控制（会话 / 可信项目 / 全局）',
      '并发控制（会话 / 可信项目 / 全局）',
      '上下文压缩（全局）',
      '子代理运行（项目）',
      '界面与显示（项目）',
      '高级设置（项目）',
    ]);
  });
  answer(proc, settings, '子代理运行（项目）');
  settings = await nextSelect('pA chinese subagent runs menu', item => {
    assert.equal(item.title, '子代理运行（项目）');
    assert(item.options.includes('后台代理结果汇报方式（当前：smart）'), JSON.stringify(item.options));
  });
  answer(proc, settings, '后台代理结果汇报方式（当前：smart）');
  let coordination = await nextSelect('pA chinese reporting menu', item => {
    assert.equal(item.title, '后台代理结果汇报方式');
    assert.equal(item.options.length, 3, JSON.stringify(item.options));
    assert.deepEqual(
      item.options.map(option => option.split(' — ')[0]),
      ['后台代理结果汇报方式：smart', '后台代理结果汇报方式：async', '后台代理结果汇报方式：swarm'],
    );
    assert(item.options[0].endsWith(' ◀ 当前'), JSON.stringify(item.options));
    assert(!item.options.some(option => /orch|：group/i.test(option)), JSON.stringify(item.options));
  });
  cancel(proc, coordination);
  settings = await nextSelect('pA chinese subagent runs after coordination cancel', item => {
    assert.equal(item.title, '子代理运行（项目）');
  });
  cancel(proc, settings);
  settings = await nextSelect('pA chinese settings categories after coordination cancel', item => {
    assert.equal(item.title, '设置');
  });
  cancel(proc, settings);
  category = await nextSelect('pA chinese category after coordination cancel', item => {
    assert.equal(item.title, '设置与定时任务');
    assert.deepEqual(item.options, ['设置', '定时任务', '返回']);
  });
  answer(proc, category, '返回');
  overview = await nextSelect('pA chinese overview', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, CHINESE_OVERVIEW);
  });
  answer(proc, overview, '角色');
  category = await nextSelect('pA chinese roles category', item => {
    assert.equal(item.title, '角色\n角色池与生成代理系统');
    assert.deepEqual(item.options, ['角色池（查看、编辑、新建）', '生成代理系统（AI）', '返回']);
    assert(!item.options.some(option => /template|orch/i.test(option)), JSON.stringify(item.options));
  });
  answer(proc, category, '返回');
  overview = await nextSelect('pA chinese overview after roles back', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, CHINESE_OVERVIEW);
  });
  cancel(proc, overview);
  await finishCommand(proc, 'pA');
  summary.flows.push({ id: 'A', purpose: 'bilingual overview + roles category + JOIN three options', selects: selects.length });

  // ---- Prompt B: switch back to English from the Chinese session ----
  const selectsBeforeB = selects.length;
  proc.send({ id: 'pB', type: 'prompt', message: '/agents' });
  overview = await nextSelect('pB chinese overview', item => assertOverviewPayload(item));
  answer(proc, overview, '设置与定时任务');
  category = await nextSelect('pB category', item => {
    assert.equal(item.title, '设置与定时任务');
    assert.deepEqual(item.options, ['设置', '定时任务', '返回']);
  });
  answer(proc, category, '设置');
  settings = await nextSelect('pB settings', item => {
    assert.equal(item.title, '设置');
    assert(item.options.includes('通用（全局）'), JSON.stringify(item.options));
  });
  answer(proc, settings, '通用（全局）');
  language = await nextSelect('pB language menu', item => {
    assert.equal(item.title, '语言（当前：中文） · 全局');
    assert.deepEqual(item.options, ['English', '中文']);
  });
  answer(proc, language, 'English');
  settings = await nextSelect('pB english settings categories after language', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, [
      'General (global)',
      'Permissions & access control (session / trusted project / global)',
      'Concurrency control (session / trusted project / global)',
      'Context compaction (global)',
      'Subagent runs (project)',
      'Interface & display (project)',
      'Advanced (project)',
    ]);
  });
  cancel(proc, settings);
  category = await nextSelect('pB english category after language', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
  });
  answer(proc, category, 'Back');
  overview = await nextSelect('pB english overview', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ENGINE_OVERVIEW);
  });
  cancel(proc, overview);
  await finishCommand(proc, 'pB');
  summary.flows.push({ id: 'B', purpose: 'switch Chinese back to English', selects: selects.length - selectsBeforeB });

  // ---- Prompt C: English JOIN check + generate wizard + non-empty pool + role config ----
  const selectsBeforeC = selects.length;
  proc.send({ id: 'pC', type: 'prompt', message: '/agents' });
  overview = await nextSelect('pC english overview', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ENGINE_OVERVIEW);
  });
  answer(proc, overview, 'Settings & schedules');
  category = await nextSelect('pC settings category', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
  });
  answer(proc, category, 'Settings');
  settings = await nextSelect('pC settings categories', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, [
      'General (global)',
      'Permissions & access control (session / trusted project / global)',
      'Concurrency control (session / trusted project / global)',
      'Context compaction (global)',
      'Subagent runs (project)',
      'Interface & display (project)',
      'Advanced (project)',
    ]);
  });
  answer(proc, settings, 'Subagent runs (project)');
  settings = await nextSelect('pC subagent runs menu', item => {
    assert.equal(item.title, 'Subagent runs (project)');
    assert(item.options.includes('Background agent reporting (current: smart)'), JSON.stringify(item.options));
  });
  answer(proc, settings, 'Background agent reporting (current: smart)');
  coordination = await nextSelect('pC english reporting menu', item => {
    assert.equal(item.title, 'Background agent reporting');
    assert.deepEqual(item.options, [
      'Background agent reporting: smart — Automatic grouping ◀ current',
      'Background agent reporting: async — Individual notifications',
      'Background agent reporting: swarm — Dynamic group',
    ]);
    assert(!item.options.some(option => /orch|: group/i.test(option)), JSON.stringify(item.options));
  });
  cancel(proc, coordination);
  settings = await nextSelect('pC subagent runs after coordination cancel', item => {
    assert.equal(item.title, 'Subagent runs (project)');
  });
  cancel(proc, settings);
  settings = await nextSelect('pC settings categories after coordination cancel', item => {
    assert.equal(item.title, 'Settings');
  });
  cancel(proc, settings);
  category = await nextSelect('pC category after coordination cancel', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
  });
  answer(proc, category, 'Back');
  overview = await nextSelect('pC overview after settings back', item => assertOverviewPayload(item));

  // Generate agent system: location -> direct description editor -> cancel -> category loops.
  answer(proc, overview, 'Roles');
  category = await nextSelect('pC roles category', item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
    assert.deepEqual(item.options, ['Role Pool (view, edit, create)', 'Generate agent system…', 'Back']);
  });
  answer(proc, category, 'Generate agent system…');
  const location = await nextSelect('pC choose location', item => {
    assert.equal(item.title, 'Choose location');
    assert.deepEqual(item.options, [
      'Project (.pi/agents/)',
      `Personal (${globalAgentsDir})`,
    ]);
  });
  answer(proc, location, 'Project (.pi/agents/)');
  const description = await proc.waitUi('editor');
  editors.push({ id: description.id, title: description.title, prefill: description.prefill ?? '' });
  assert.equal(description.title, 'Describe the outcome, inputs, tools, success criteria, constraints, and failure behavior');
  assert.equal(description.prefill ?? '', '');
  cancel(proc, description);
  category = await nextSelect('pC roles category after editor cancel', item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
    assert.deepEqual(item.options, ['Role Pool (view, edit, create)', 'Generate agent system…', 'Back']);
  });

  // Non-empty Role Pool: fixture-legacy row, actions, manual New role cancel, zero writes.
  answer(proc, category, 'Role Pool (view, edit, create)');
  let pool = await nextSelect('pC role pool', item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/, JSON.stringify(item.title));
    const suffix = item.options.slice(-5);
    assert.deepEqual(suffix, ['New role', 'Search', 'Change source', 'Refresh', 'Back']);
    assert(!item.options.some(option => /legend/i.test(option)), 'legend must not be selectable');
    assert(!item.options.some(option => /template/i.test(option)), 'templates entry must be gone');
    assert(optionStarting(item, 'fixture-legacy [').includes('Legacy fixed-model fixture role'), JSON.stringify(item.options));
  });
  pool = await (async () => {
    answer(proc, pool, 'New role');
    const scope = await nextSelect('pC create role scope', item => {
      assert.equal(item.title, 'Create role — choose scope');
      assert.deepEqual(item.options, [
        'Project (.pi/agents/) — trusted; overrides global',
        `Global (${globalAgentsDir})`,
        'Back',
      ]);
    });
    answer(proc, scope, `Global (${globalAgentsDir})`);
    const nameInput = await proc.waitUi('input');
    inputs.push({ id: nameInput.id, title: nameInput.title, prefill: nameInput.value ?? nameInput.prefill ?? '' });
    assert.equal(nameInput.title, 'New role name (required; ASCII portable, no spaces/path separators, ≤100)');
    cancel(proc, nameInput);
    return await nextSelect('pC role pool after new role cancel', item => {
      assert.match(item.title, /^Role Pool \(\d+\)$/, JSON.stringify(item.title));
      assert.deepEqual(item.options.slice(-5), ['New role', 'Search', 'Change source', 'Refresh', 'Back']);
      assert(optionStarting(item, 'fixture-legacy ['));
    });
  })();

  // Open the pre-seeded role and configure model/thinking.
  const legacyRow = optionStarting(pool, 'fixture-legacy [');
  answer(proc, pool, legacyRow);
  let config = await nextSelect('pC config initial', item => {
    assertConfigHeader(item, [
      'Model: legacy/provider-missing — unavailable',
      'Thinking: high — unverified',
      'Warnings / unverified (1)',
    ]);
    assert(item.options.includes('Model and reasoning · Model: legacy/provider-missing'), JSON.stringify(item.options));
    assert(item.options.includes('Model and reasoning · Thinking: high'), JSON.stringify(item.options));
    assert(item.options.includes('Preview & save (blocked — review errors)'), JSON.stringify(item.options));
  });

  // Open model selector: only host available providers, repair item, no catalog-only.
  answer(proc, config, 'Model and reasoning · Model: legacy/provider-missing');
  let providerMenu = await nextSelect('pC provider menu', item => {
    assert(item.title.startsWith('Model provider — choose an available provider, inherit, repair a stale reference, or type an exact provider/modelId'), item.title);
    const match = /(\d+) available models? from host getAvailable\(\)/.exec(item.title);
    assert(match, `missing available count in ${item.title}`);
    assert(Number(match[1]) >= 3, `expected at least 3 available models, got ${match[1]}: ${item.title}`);
    assert.equal(item.options[0], 'inherit (parent model)');
    assert.equal(item.options[1], 'Repair current unavailable model: legacy/provider-missing (unavailable)');
    assert(item.options.includes('fixture-host'), JSON.stringify(item.options));
    assert(item.options.includes('offline-script'), JSON.stringify(item.options));
    assert(!item.options.includes('catalog-only'), `catalog-only leaked as provider: ${JSON.stringify(item.options)}`);
    assert(!item.options.some(option => /ghost|catalog-only/i.test(option)), JSON.stringify(item.options));
    assert.equal(item.options.at(-1), 'Type provider/model manually…');
  });
  const providerMenuTitle = providerMenu.title;
  answer(proc, providerMenu, 'fixture-host');
  let modelMenu = await nextSelect('pC fixture-host model menu', item => {
    assert.equal(item.title, 'Model — provider fixture-host (host available models only)');
    assert.deepEqual(item.options, [
      'fixture-host/plain — available · no reasoning · thinking: off',
      'fixture-host/reasoner — available · reasoning · thinking: off, low, high',
      'Type model id manually…',
    ]);
  });
  cancel(proc, modelMenu); // Esc model list returns to provider selector, draft unchanged.
  providerMenu = await nextSelect('pC provider menu after model cancel', item => {
    assert.equal(item.title, providerMenuTitle);
    assert(item.options.includes('Repair current unavailable model: legacy/provider-missing (unavailable)'));
  });
  cancel(proc, providerMenu); // Esc provider selector returns to config, draft unchanged.
  config = await nextSelect('pC config after model cancel', item => {
    assertConfigHeader(item, ['Model: legacy/provider-missing — unavailable']);
  });

  // Repair flow: Esc keeps draft; exact available ref repairs it.
  answer(proc, config, 'Model and reasoning · Model: legacy/provider-missing');
  providerMenu = await nextSelect('pC provider menu for repair', item => {
    assert(item.options.includes('Repair current unavailable model: legacy/provider-missing (unavailable)'));
  });
  answer(proc, providerMenu, 'Repair current unavailable model: legacy/provider-missing (unavailable)');
  let repairInput = await proc.waitUi('input');
  inputs.push({ id: repairInput.id, title: repairInput.title, placeholder: repairInput.placeholder ?? '' });
  assert.equal(repairInput.title, 'Repair model reference — current legacy/provider-missing is unavailable. Enter an exact available provider/modelId, inherit, or Esc to keep the draft unchanged');
  assert.equal(repairInput.placeholder ?? '', 'legacy/provider-missing');
  cancel(proc, repairInput);
  providerMenu = await nextSelect('pC provider menu after repair esc', item => {
    assert(item.options.includes('Repair current unavailable model: legacy/provider-missing (unavailable)'));
  });
  answer(proc, providerMenu, 'Repair current unavailable model: legacy/provider-missing (unavailable)');
  repairInput = await proc.waitUi('input');
  inputs.push({ id: repairInput.id, title: repairInput.title, placeholder: repairInput.placeholder ?? '' });
  assert.equal(repairInput.title, 'Repair model reference — current legacy/provider-missing is unavailable. Enter an exact available provider/modelId, inherit, or Esc to keep the draft unchanged');
  assert.equal(repairInput.placeholder ?? '', 'legacy/provider-missing');
  proc.respond(repairInput, { value: 'fixture-host/reasoner' });
  config = await nextSelect('pC config after repair', item => {
    assertConfigHeader(item, [
      'Model: fixture-host/reasoner — available',
      'Thinking: high — supported [supported: off, low, high]',
      'Modified: yes',
    ]);
    assert(item.options.includes('Model and reasoning · Model: fixture-host/reasoner'), JSON.stringify(item.options));
    assert(item.options.includes('Model and reasoning · Thinking: high'), JSON.stringify(item.options));
  });

  // Thinking menu for reasoner: exact host-supported subset, cancel returns unchanged.
  answer(proc, config, 'Model and reasoning · Thinking: high');
  const reasonerThinking = await nextSelect('pC reasoner thinking menu', item => {
    assert.equal(
      item.title,
      'Thinking level — model fixture-host/reasoner (available)\nModel source: role pin (Global)\nSupported by host: off, low, high',
    );
    assert.deepEqual(item.options, [
      'inherit (parent reasoning)',
      'off (disable reasoning) — supported',
      'low — supported',
      'high — supported ✓',
    ]);
    assert(!item.options.some(option => /minimal|medium|xhigh|max/i.test(option)), JSON.stringify(item.options));
  });
  cancel(proc, reasonerThinking);
  config = await nextSelect('pC config after thinking cancel', item => {
    assertConfigHeader(item, [
      'Model: fixture-host/reasoner — available',
      'Thinking: high — supported [supported: off, low, high]',
    ]);
  });

  // Switch to non-reasoning model: existing thinking becomes unsupported, Thinking offers inherit + off.
  answer(proc, config, 'Model and reasoning · Model: fixture-host/reasoner');
  providerMenu = await nextSelect('pC provider menu after repair', item => {
    assert(!item.options.some(option => /Repair current unavailable model/.test(option)), JSON.stringify(item.options));
    assert(item.options.includes('fixture-host'));
  });
  answer(proc, providerMenu, 'fixture-host');
  modelMenu = await nextSelect('pC fixture-host model menu after repair', item => {
    assert.equal(item.title, 'Model — provider fixture-host (host available models only)');
    assert.deepEqual(item.options, [
      'fixture-host/plain — available · no reasoning · thinking: off',
      'fixture-host/reasoner — available · reasoning · thinking: off, low, high',
      'Type model id manually…',
    ]);
  });
  answer(proc, modelMenu, 'fixture-host/plain — available · no reasoning · thinking: off');
  config = await nextSelect('pC config after switch to plain', item => {
    assertConfigHeader(item, [
      'Model: fixture-host/plain — available',
      'Thinking: high — unsupported',
      'Modified: yes',
    ]);
  });
  assert(
    proc.uiRequests('notify').some(event => /Model set to fixture-host\/plain, but the existing thinking setting "high" is unsupported/.test(event.message ?? '')),
    `missing unsupported thinking warning: ${JSON.stringify(proc.uiRequests('notify'))}`,
  );
  answer(proc, config, 'Model and reasoning · Thinking: high');
  const plainThinking = await nextSelect('pC plain thinking menu', item => {
    assert(item.title.startsWith('Thinking level — model fixture-host/plain (available)'), item.title);
    assert(item.title.includes('Supported by host: off'), item.title);
    assert(item.title.includes('Current thinking "high" is not supported by this model and blocks saving; choose a supported level or inherit.'), item.title);
    assert.deepEqual(item.options, [
      'inherit (parent reasoning)',
      'off (disable reasoning) — supported',
    ]);
    assert(!item.options.some(option => /minimal|low|medium|high|xhigh|max/i.test(option)), JSON.stringify(item.options));
  });
  answer(proc, plainThinking, 'off (disable reasoning) — supported');
  config = await nextSelect('pC config after thinking off', item => {
    assertConfigHeader(item, [
      'Model: fixture-host/plain — available',
      'Thinking: off — supported [supported: off]',
      'Modified: yes',
    ]);
  });

  // Back with a dirty draft: discard writes zero role files and returns to the pool.
  answer(proc, config, 'Back');
  const dirtyPrompt = await nextSelect('pC dirty discard prompt', item => {
    assert.equal(item.title, 'Unsaved changes — default is to keep editing your draft (zero writes).');
    assert.deepEqual(item.options, [
      'Continue editing (draft preserved)',
      'Preview and save changes',
      'Discard changes (zero writes, reload later)',
    ]);
  });
  answer(proc, dirtyPrompt, 'Discard changes (zero writes, reload later)');
  pool = await nextSelect('pC role pool after discard', item => {
    assert.match(item.title, /^Role Pool \(\d+\)$/, JSON.stringify(item.title));
    assert.deepEqual(item.options.slice(-5), ['New role', 'Search', 'Change source', 'Refresh', 'Back']);
  });
  answer(proc, pool, 'Back');
  category = await nextSelect('pC roles category after pool back', item => {
    assert.equal(item.title, 'Roles\nRole Pool and generated agent systems');
    assert.deepEqual(item.options, ['Role Pool (view, edit, create)', 'Generate agent system…', 'Back']);
  });
  answer(proc, category, 'Back');
  overview = await nextSelect('pC overview after roles back', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ENGINE_OVERVIEW);
  });
  cancel(proc, overview);
  await finishCommand(proc, 'pC');
  summary.flows.push({ id: 'C', purpose: 'JOIN/generate wizard/pool/config host models & thinking/discard', selects: selects.length - selectsBeforeC });

  summary.inspected = {
    providerMenuTitle,
    reasonerThinkingOptions: reasonerThinking.options,
    plainThinkingOptions: plainThinking.options,
    editorTitles: editors.map(editor => editor.title),
    inputTitles: inputs.map(input => input.title),
  };

  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(readJsonl(providerLog).length, 0, `menu phase called provider: ${JSON.stringify(readJsonl(providerLog))}`);
  assert.equal(readJsonl(fsState.networkLog).length, 0, `unexpected network attempts: ${JSON.stringify(readJsonl(fsState.networkLog))}`);
  const assistantMessages = proc.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant');
  assert.equal(assistantMessages.length, 0, 'menu phase produced assistant messages');
  assert.equal(proc.records.filter(event => event.type === 'tool_execution_end').length, 0, 'menu phase executed tools');
  assert.equal(readFileSync(legacyRolePath).equals(legacyRoleBytes), true, 'role file changed during menu phase');
  const workAfter = snapshotTree(work);
  const agentRolesAfter = snapshotTree(globalAgentsDir);
  assert.deepEqual(diffMaps(summary.before.workTree, Object.fromEntries(workAfter)), [], `work tree changed: ${JSON.stringify(diffMaps(summary.before.workTree, Object.fromEntries(workAfter)))}`);
  assert.deepEqual(diffMaps(summary.before.globalAgents, Object.fromEntries(agentRolesAfter)), [], `global agents dir changed: ${JSON.stringify(diffMaps(summary.before.globalAgents, Object.fromEntries(agentRolesAfter)))}`);
  assert.equal(existsSync(path.join(work, '.pi', 'agents')), false, 'project agents dir must not be created');
  summary.roleWrites = 0;
  summary.projectRoleFilesCreated = 0;
  summary.dispatchCount = 0;
  summary.providerTurns = readJsonl(providerLog).length;
  summary.networkEvents = readJsonl(fsState.networkLog).length;
  summary.globalSettingsAfter = existsSync(globalCanonical) ? JSON.parse(readFileSync(globalCanonical, 'utf8')) : null;
  assert.deepEqual(summary.globalSettingsAfter, { language: 'en' }, `unexpected global canonical: ${JSON.stringify(summary.globalSettingsAfter)}`);
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `process exit ${exitCode}: ${proc.stderr()}`);
  summary.exitCode = exitCode;
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  if (proc && !proc.isClosed()) {
    console.error(JSON.stringify({
      selects: selects.slice(-15),
      editors,
      inputs,
      notifies: proc.uiRequests('notify').slice(-20),
      records: proc.records.slice(-30),
      stderr: proc.stderr(),
      provider: readJsonl(providerLog),
      network: readJsonl(fsState.networkLog),
    }, null, 2));
    await proc.kill();
  }
  throw error;
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
