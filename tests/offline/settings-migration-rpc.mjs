import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import {
  defaultPi,
  offlineDir,
  spawnPiRpc,
  assertOverviewPayload,
  until,
} from './rpc-harness.mjs';

// Real Pi 1.10.0 offline RPC acceptance for settings migration + localization:
// - both legacy global/project subagents.json files exist before startup;
// - first global load byte-copies to forgeharness.json, project startup does not copy;
// - language and Computer use edits rewrite only their global keys;
// - a real trusted project JOIN edit is the first project canonical write and is filtered;
// - legacy files stay byte-identical, no false turn-limit notice is emitted;
// - restart keeps Chinese, then switching back to English persists only the global key.

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'todo-provider.js');
const root = mkdtempSync(path.join(offlineDir, '.settings-migration-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
mkdirSync(path.join(work, '.pi'), { recursive: true });
const scriptFile = path.join(root, 'script.json');
const providerLog = path.join(root, 'provider.jsonl');
writeFileSync(scriptFile, JSON.stringify([{ text: 'unused fixture turn' }]));

const globalLegacyBytes = Buffer.from(JSON.stringify({
  maxConcurrent: 8,
  language: 'en',
  defaultJoinMode: 'smart',
  computerUse: false,
}, null, 2), 'utf8');
const projectLegacyBytes = Buffer.from(JSON.stringify({
  maxConcurrent: 4,
  language: 'en',
  computerUse: false,
  defaultJoinMode: 'group',
  debugCapturePaths: { personal: 'C:/outside-project/private' },
}, null, 2), 'utf8');

const fsState = createIsolatedEnv(root, {
  extra: {
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_PROVIDER_LOG: providerLog,
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
  },
});
const env = fsState.env;
const agentDir = fsState.agent;
writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
const globalCanonical = path.join(agentDir, 'forgeharness.json');
const globalLegacy = path.join(agentDir, 'subagents.json');
const projectCanonical = path.join(work, '.pi', 'forgeharness.json');
const projectLegacy = path.join(work, '.pi', 'subagents.json');
writeFileSync(globalLegacy, globalLegacyBytes);
writeFileSync(projectLegacy, projectLegacyBytes);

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
function digestState() {
  return {
    globalCanonical: sha256(globalCanonical),
    globalLegacy: sha256(globalLegacy),
    projectCanonical: sha256(projectCanonical),
    projectLegacy: sha256(projectLegacy),
  };
}
function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
function assertNoLimitNotice(proc, label) {
  const raw = JSON.stringify(proc.records);
  assert(!raw.includes('Default max turns changed'), `${label}: unexpected turn-limit notice`);
  assert(!raw.includes('Per-agent token warning threshold changed'), `${label}: unexpected token-threshold notice`);
  assert(!raw.includes('默认最大轮次已从'), `${label}: unexpected Chinese turn-limit notice`);
  const notices = proc.uiRequests('notify').filter(e => /max turns|最大轮次/i.test(e.message ?? ''));
  assert.equal(notices.length, 0, `${label}: unexpected limit notify ${JSON.stringify(notices)}`);
}

function makeSelectHelper(proc, log) {
  return async function nextSelect(description, predicate) {
    const event = await proc.waitUi('select');
    const item = {
      id: event.id,
      type: event.type,
      method: event.method,
      title: event.title,
      options: [...(event.options ?? [])],
    };
    log.push(item);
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

const summary = {
  versions,
  entry: extension,
  trust: {
    source: 'isolated agent/settings.json defaultProjectTrust=always + --approve',
    isolatedAgentDir: agentDir,
  },
  before: digestState(),
  processes: [],
};

let proc;
try {
  // ---- Process 1: legacy migration, language switch, Computer use, project JOIN ----
  proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'settings-rpc-1' });
  const selects = [];
  const nextSelect = makeSelectHelper(proc, selects);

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

  // First overview: default English; global legacy has been copied byte-for-byte,
  // while the trusted project legacy is a read-only fallback (no project canonical).
  proc.send({ id: 'p1-open', type: 'prompt', message: '/agents' });
  let overview = await nextSelect('p1 english overview', item => assertOverviewPayload(item));
  assert.deepEqual(overview.options, ['Runs', 'Roles', 'Workflows', 'Settings & schedules', 'Health & diagnostics', 'Top widget']);
  assert(existsSync(globalCanonical), 'global canonical was not created on first load');
  assert(readFileSync(globalCanonical).equals(globalLegacyBytes), 'global migration copy is not byte-identical');
  assert.equal(existsSync(projectCanonical), false, 'project startup must not copy legacy file');
  assert(readFileSync(projectLegacy).equals(projectLegacyBytes), 'project legacy changed on startup');
  assert(readFileSync(globalLegacy).equals(globalLegacyBytes), 'global legacy changed on startup');
  summary.afterStartup = digestState();

  // English overview -> Settings & schedules -> Settings -> General -> Language -> 中文.
  answer(proc, overview, 'Settings & schedules');
  let category = await nextSelect('p1 settings category', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
  });
  answer(proc, category, 'Settings');
  const EN_CATEGORIES = [
    'General (global)',
    'Permissions & access control (session / trusted project / global)',
    'Concurrency control (session / trusted project / global)',
    'Context compaction (global)',
    'Subagent runs (project)',
    'Interface & display (project)',
    'Advanced (project)',
  ];
  const ZH_CATEGORIES = [
    '通用（全局）',
    '权限与访问控制（会话 / 可信项目 / 全局）',
    '并发控制（会话 / 可信项目 / 全局）',
    '上下文压缩（全局）',
    '子代理运行（项目）',
    '界面与显示（项目）',
    '高级设置（项目）',
  ];
  let settings = await nextSelect('p1 settings categories', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, EN_CATEGORIES);
  });
  // General is a direct entry: no one-item sub-page.
  answer(proc, settings, 'General (global)');
  const language = await nextSelect('p1 language menu', item => {
    assert.equal(item.title, 'Language (current: English) · global');
    assert.deepEqual(item.options, ['English', '中文']);
  });
  answer(proc, language, '中文');
  // After the edit the settings loop redraws the category list in the new
  // language (labels regenerated); Esc then returns to the parent category.
  settings = await nextSelect('p1 chinese categories after language', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, ZH_CATEGORIES);
  });
  cancel(proc, settings);
  category = await nextSelect('p1 category after language', item => {
    assert.equal(item.title, '设置与定时任务');
    assert.deepEqual(item.options, ['设置', '定时任务', '返回']);
  });
  const globalAfterLanguage = readJson(globalCanonical);
  assert.deepEqual(globalAfterLanguage, {
    maxConcurrent: 8,
    language: 'zh',
    defaultJoinMode: 'smart',
    computerUse: false,
  });
  assert.equal(existsSync(projectCanonical), false, 'language switch must not write project settings');
  assert(readFileSync(projectLegacy).equals(projectLegacyBytes), 'language switch changed project legacy');
  assert(readFileSync(globalLegacy).equals(globalLegacyBytes), 'language switch changed global legacy');
  assertNoLimitNotice(proc, 'after language switch');
  const languageNotices = proc.uiRequests('notify').filter(e => e.message === '语言已设为 中文');
  assert(languageNotices.length >= 1, `missing Chinese language toast: ${JSON.stringify(proc.uiRequests('notify'))}`);
  summary.afterLanguage = { global: globalAfterLanguage, files: digestState() };

  // Chinese category -> Settings -> Permissions & access control -> Computer use toggle (global only).
  answer(proc, category, '设置');
  settings = await nextSelect('p1 chinese settings categories', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, ZH_CATEGORIES);
  });
  answer(proc, settings, '权限与访问控制（会话 / 可信项目 / 全局）');
  settings = await nextSelect('p1 chinese settings menu', item => {
    assert.equal(item.title, '权限与访问控制（会话 / 可信项目 / 全局）');
    assert(item.options.includes('Computer use（当前：关闭 · 全局）'), JSON.stringify(item.options));
    assert(item.options.some(option => option.startsWith('权限模式（当前生效：标准')), JSON.stringify(item.options));
    assert(!item.options.some(option => /免费|free/i.test(option)), `free toggle leaked: ${JSON.stringify(item.options)}`);
  });
  answer(proc, settings, 'Computer use（当前：关闭 · 全局）');
  // After an edit the group page redraws; Esc from the page returns to categories.
  settings = await nextSelect('p1 chinese permissions page after computer use', item => {
    assert.equal(item.title, '权限与访问控制（会话 / 可信项目 / 全局）');
    assert(item.options.includes('Computer use（当前：开启 · 全局）'), JSON.stringify(item.options));
  });
  cancel(proc, settings);
  settings = await nextSelect('p1 chinese categories after computer use', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, ZH_CATEGORIES);
  });
  cancel(proc, settings);
  category = await nextSelect('p1 category after computer use', item => {
    assert.equal(item.title, '设置与定时任务');
    assert.deepEqual(item.options, ['设置', '定时任务', '返回']);
  });
  const globalAfterComputerUse = readJson(globalCanonical);
  assert.deepEqual(globalAfterComputerUse, {
    maxConcurrent: 8,
    language: 'zh',
    defaultJoinMode: 'smart',
    computerUse: true,
  });
  assert.equal(existsSync(projectCanonical), false, 'Computer use toggle must not write project settings');
  assert(readFileSync(projectLegacy).equals(projectLegacyBytes), 'Computer use toggle changed project legacy');
  assert(readFileSync(globalLegacy).equals(globalLegacyBytes), 'Computer use toggle changed global legacy');
  assertNoLimitNotice(proc, 'after computer use toggle');
  const computerUseNotices = proc.uiRequests('notify').filter(e => /Computer use 已开启/.test(e.message ?? ''));
  assert(computerUseNotices.length >= 1, `missing Computer use toast: ${JSON.stringify(proc.uiRequests('notify'))}`);
  summary.afterComputerUse = { global: globalAfterComputerUse, files: digestState() };

  // Chinese category -> Settings -> Subagent runs -> Background agent reporting;
  // three reporting options only; save project scope.
  answer(proc, category, '设置');
  settings = await nextSelect('p1 settings categories for coordination', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, ZH_CATEGORIES);
  });
  answer(proc, settings, '子代理运行（项目）');
  settings = await nextSelect('p1 subagent runs menu', item => {
    assert.equal(item.title, '子代理运行（项目）');
    assert(item.options.includes('后台代理结果汇报方式（当前：smart）'), JSON.stringify(item.options));
    assert.deepEqual(item.options, ['会话上限（代理数：不限（继承），轮次：不限（继承））', '默认最大轮次（当前：30）', '宽限轮次（当前：5）',
      '后台代理结果汇报方式（当前：smart）', '单个子代理 token 预警阈值（当前：0）', '定时任务（当前：开启）']);
  });
  answer(proc, settings, '后台代理结果汇报方式（当前：smart）');
  let coordination = await nextSelect('p1 reporting menu', item => {
    assert.equal(item.title, '后台代理结果汇报方式');
    assert.equal(item.options.length, 3, `expected three reporting options: ${JSON.stringify(item.options)}`);
    assert.deepEqual(
      item.options.map(option => option.split(' — ')[0]),
      ['后台代理结果汇报方式：smart', '后台代理结果汇报方式：async', '后台代理结果汇报方式：swarm'],
    );
    assert(item.options[0].endsWith(' ◀ 当前'), JSON.stringify(item.options));
    assert(!item.options.some(option => /orch|：group/i.test(option)), `legacy value leaked into reporting menu: ${JSON.stringify(item.options)}`);
  });
  answer(proc, coordination, '后台代理结果汇报方式：swarm — 动态协作组');
  settings = await nextSelect('p1 subagent runs page after swarm', item => {
    assert.equal(item.title, '子代理运行（项目）');
    assert(item.options.includes('后台代理结果汇报方式（当前：swarm）'), JSON.stringify(item.options));
  });
  assert(existsSync(projectCanonical), 'project canonical was not created by trusted JOIN edit');
  const projectAfterJoin = readJson(projectCanonical);
  // Narrow project patch: only defaultJoinMode changes; legacy project fields
  // stay byte/semantic unchanged and inherited global values (e.g. global
  // maxConcurrent 8, language, computerUse) are never copied into the project.
  assert.deepEqual(projectAfterJoin, { maxConcurrent: 4, defaultJoinMode: 'swarm' }, `unexpected project canonical after JOIN edit: ${JSON.stringify(projectAfterJoin)}`);
  const globalAfterJoin = readJson(globalCanonical);
  assert.deepEqual(globalAfterJoin, globalAfterComputerUse, 'project JOIN edit must not change global canonical');
  assert(readFileSync(projectLegacy).equals(projectLegacyBytes), 'project JOIN edit changed project legacy');
  assert(readFileSync(globalLegacy).equals(globalLegacyBytes), 'project JOIN edit changed global legacy');
  assertNoLimitNotice(proc, 'after project JOIN');
  summary.afterJoin = { project: projectAfterJoin, global: globalAfterJoin, files: digestState() };

  // Leave the reporting submenu's parent group page, then the settings categories.
  cancel(proc, settings);
  settings = await nextSelect('p1 chinese categories after coordination', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, ZH_CATEGORIES);
  });
  cancel(proc, settings);
  category = await nextSelect('p1 category after coordination', item => {
    assert.equal(item.title, '设置与定时任务');
    assert.deepEqual(item.options, ['设置', '定时任务', '返回']);
  });
  answer(proc, category, '返回');
  overview = await nextSelect('p1 chinese overview after back', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ['运行管理', '角色', '工作流', '设置与定时任务', '健康检查与诊断', '顶部统计栏']);
  });
  cancel(proc, overview);
  await finishCommand(proc, 'p1-open');
  summary.processes.push({ run: 1, commands: commandNames, selectCount: selects.length });

  assertNoLimitNotice(proc, 'process 1');
  assert.equal(readJsonl(providerLog).length, 0, 'menu phase called the provider');
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').length, 0);
  const exit1 = await proc.stop();
  assert.equal(exit1, 0, `process 1 exit ${exit1}: ${proc.stderr()}`);
  summary.processes[0].exitCode = exit1;
  summary.afterProcess1 = digestState();

  // ---- Process 2: restart stays Chinese, switch back to English, only global key changes ----
  const projectBytesBeforeRestart = readFileSync(projectCanonical);
  proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'settings-rpc-2' });
  const selects2 = [];
  const nextSelect2 = makeSelectHelper(proc, selects2);
  proc.send({ id: 'p2-open', type: 'prompt', message: '/agents' });
  overview = await nextSelect2('p2 chinese overview', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ['运行管理', '角色', '工作流', '设置与定时任务', '健康检查与诊断', '顶部统计栏']);
  });
  summary.restartOverview = { title: overview.title, options: overview.options };
  answer(proc, overview, '设置与定时任务');
  category = await nextSelect2('p2 category', item => {
    assert.equal(item.title, '设置与定时任务');
    assert.deepEqual(item.options, ['设置', '定时任务', '返回']);
  });
  answer(proc, category, '设置');
  settings = await nextSelect2('p2 settings categories', item => {
    assert.equal(item.title, '设置');
    assert.deepEqual(item.options, ZH_CATEGORIES);
  });
  // General is a direct entry: category selection opens the language picker.
  answer(proc, settings, '通用（全局）');
  const language2 = await nextSelect2('p2 language menu', item => {
    assert.equal(item.title, '语言（当前：中文） · 全局');
    assert.deepEqual(item.options, ['English', '中文']);
  });
  answer(proc, language2, 'English');
  settings = await nextSelect2('p2 english categories after english', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, EN_CATEGORIES);
  });
  cancel(proc, settings);
  category = await nextSelect2('p2 category after english', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
  });
  const globalAfterEnglish = readJson(globalCanonical);
  assert.deepEqual(globalAfterEnglish, {
    maxConcurrent: 8,
    language: 'en',
    defaultJoinMode: 'smart',
    computerUse: true,
  });
  assert(readFileSync(projectCanonical).equals(projectBytesBeforeRestart), 'switching language changed project canonical');
  assert(readFileSync(projectLegacy).equals(projectLegacyBytes), 'process 2 changed project legacy');
  assert(readFileSync(globalLegacy).equals(globalLegacyBytes), 'process 2 changed global legacy');
  assertNoLimitNotice(proc, 'process 2');
  answer(proc, category, 'Back');
  overview = await nextSelect2('p2 english overview after back', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ['Runs', 'Roles', 'Workflows', 'Settings & schedules', 'Health & diagnostics', 'Top widget']);
  });
  cancel(proc, overview);
  await finishCommand(proc, 'p2-open');
  assertNoLimitNotice(proc, 'process 2 final');
  assert.equal(readJsonl(providerLog).length, 0, 'process 2 called the provider');
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  const exit2 = await proc.stop();
  assert.equal(exit2, 0, `process 2 exit ${exit2}: ${proc.stderr()}`);
  summary.processes.push({ run: 2, selectCount: selects2.length, exitCode: exit2 });
  summary.afterEnglish = { global: globalAfterEnglish, files: digestState() };

  // ---- Process 3: untrusted project + legacy group + stale group response ----
  // Deny trust in the isolated agent store and launch with --no-approve, so
  // project files must never be read back or written while global settings
  // remain usable. Seed a stored legacy "group" to verify display-only smart.
  writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'never' }));
  const globalWithLegacyGroup = { ...readJson(globalCanonical), defaultJoinMode: 'group' };
  writeFileSync(globalCanonical, JSON.stringify(globalWithLegacyGroup, null, 2));
  const globalGroupBytes = readFileSync(globalCanonical);
  const projectBytesBeforeUntrusted = readFileSync(projectCanonical);
  const rpcArgs3 = rpcArgs.map(arg => arg === '--approve' ? '--no-approve' : arg);
  proc = spawnPiRpc({ pi, args: rpcArgs3, cwd: work, env, label: 'settings-rpc-3' });
  const selects3 = [];
  const nextSelect3 = makeSelectHelper(proc, selects3);
  proc.send({ id: 'p3-open', type: 'prompt', message: '/agents' });
  overview = await nextSelect3('p3 english overview', item => {
    assertOverviewPayload(item);
    assert.deepEqual(item.options, ['Runs', 'Roles', 'Workflows', 'Settings & schedules', 'Health & diagnostics', 'Top widget']);
  });
  answer(proc, overview, 'Settings & schedules');
  category = await nextSelect3('p3 category', item => {
    assert.equal(item.title, 'Settings & schedules');
    assert.deepEqual(item.options, ['Settings', 'Schedules', 'Back']);
  });
  answer(proc, category, 'Settings');
  settings = await nextSelect3('p3 settings categories', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, EN_CATEGORIES);
  });
  answer(proc, settings, EN_CATEGORIES[2]);
  settings = await nextSelect3('p3 concurrency', item => {
    assert.equal(item.title, EN_CATEGORIES[2]);
    assert.equal(item.options.length, 4);
    assert.equal(item.options[0], 'Agent: 8 · from global');
  });
  answer(proc, settings, settings.options[0]);
  const scopes = await nextSelect3('p3 agent limits', item => {
    assert.equal(item.title, 'Agent concurrency · effective 8 · from global');
    assert.match(item.options[1], /^trusted project · /);
  });
  answer(proc, scopes, scopes.options[1]);
  const denied = await nextSelect3('p3 denied project override', item => assert.deepEqual(item.options, scopes.options));
  assert(proc.uiRequests('notify').some(e => e.message === 'Project is not trusted.'));
  cancel(proc, denied);
  settings = await nextSelect3('p3 leave concurrency', item => assert.equal(item.title, EN_CATEGORIES[2]));
  cancel(proc, settings);
  settings = await nextSelect3('p3 back to categories', item => assert.deepEqual(item.options, EN_CATEGORIES));
  answer(proc, settings, 'Subagent runs (project)');
  settings = await nextSelect3('p3 subagent runs menu', item => {
    assert.equal(item.title, 'Subagent runs (project)');
    assert(item.options.includes('Background agent reporting (current: smart)'), JSON.stringify(item.options));
    assert(item.options.includes('Per-agent token warning threshold (current: 0)'), JSON.stringify(item.options));
  });
  answer(proc, settings, 'Background agent reporting (current: smart)');
  const coordination3 = await nextSelect3('p3 reporting menu', item => {
    assert.equal(item.title, 'Background agent reporting');
    assert.deepEqual(item.options, [
      'Background agent reporting: smart — Automatic grouping ◀ current',
      'Background agent reporting: async — Individual notifications',
      'Background agent reporting: swarm — Dynamic group',
    ]);
  });
  // A stale "group" response must be ignored with a warning: no write, no dispatch.
  proc.respond(coordination3, { value: 'Background agent reporting: group — Legacy' });
  const stale3 = await nextSelect3('p3 reporting menu after stale group response', item => {
    assert.equal(item.title, 'Background agent reporting');
    assert.equal(item.options.length, 3, JSON.stringify(item.options));
  });
  await until(
    () => proc.uiRequests('notify').some(e => /Unexpected reporting option/i.test(e.message ?? '')),
    'stale group warning',
  );
  cancel(proc, stale3);
  settings = await nextSelect3('p3 subagent runs after reporting cancel', item => {
    assert.equal(item.title, 'Subagent runs (project)');
  });
  assert(readFileSync(globalCanonical).equals(globalGroupBytes), 'stale group response changed global canonical');
  assert(readFileSync(projectCanonical).equals(projectBytesBeforeUntrusted), 'stale group response changed project canonical');

  // Editing a project-scoped setting in an untrusted project applies in-session
  // only and visibly warns that persistence failed, without touching project files.
  answer(proc, settings, 'Per-agent token warning threshold (current: 0)');
  const input3 = await proc.waitUi('input');
  assert.equal(input3.title, 'Per-subagent token warning threshold (0 = off; warnings do not stop the agent)');
  proc.respond(input3, { value: '5' });
  await until(
    () => proc.uiRequests('notify').some(e => /Per-agent token warning threshold set to 5 \(session only; failed to persist\)/.test(e.message ?? '')),
    'untrusted project persistence warning',
  );
  settings = await nextSelect3('p3 subagent runs after untrusted edit', item => {
    assert.equal(item.title, 'Subagent runs (project)');
    assert(item.options.includes('Per-agent token warning threshold (current: 5)'), JSON.stringify(item.options));
  });
  cancel(proc, settings);
  settings = await nextSelect3('p3 settings categories after untrusted edit', item => {
    assert.equal(item.title, 'Settings');
    assert.deepEqual(item.options, EN_CATEGORIES);
  });
  cancel(proc, settings);
  category = await nextSelect3('p3 category after untrusted edit', item => {
    assert.equal(item.title, 'Settings & schedules');
  });
  cancel(proc, category);
  overview = await nextSelect3('p3 overview after untrusted edit', item => assertOverviewPayload(item));
  cancel(proc, overview);
  await finishCommand(proc, 'p3-open');
  assertNoLimitNotice(proc, 'process 3');
  assert.equal(readJsonl(providerLog).length, 0, 'process 3 called the provider');
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(readFileSync(globalCanonical).equals(globalGroupBytes), true, 'process 3 changed global canonical');
  assert.equal(readFileSync(projectCanonical).equals(projectBytesBeforeUntrusted), true, 'process 3 changed project canonical');
  assert(readFileSync(projectLegacy).equals(projectLegacyBytes), 'process 3 changed project legacy');
  assert(readFileSync(globalLegacy).equals(globalLegacyBytes), 'process 3 changed global legacy');
  const exit3 = await proc.stop();
  assert.equal(exit3, 0, `process 3 exit ${exit3}: ${proc.stderr()}`);
  summary.processes.push({ run: 3, trust: 'defaultProjectTrust=never + --no-approve', selectCount: selects3.length, exitCode: exit3 });
  summary.afterUntrusted = { global: readJson(globalCanonical), files: digestState() };

  assert.equal(readJsonl(fsState.networkLog).length, 0, `unexpected network attempts: ${JSON.stringify(readJsonl(fsState.networkLog))}`);
  summary.networkEvents = readJsonl(fsState.networkLog).length;
  summary.providerTurns = readJsonl(providerLog).length;
  summary.limitNoticeEvents = 0;
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  if (proc && !proc.isClosed()) {
    console.error(JSON.stringify({
      records: proc.records.slice(-30),
      stderr: proc.stderr(),
      network: readJsonl(fsState.networkLog),
      provider: readJsonl(providerLog),
      globalCanonical: existsSync(globalCanonical) ? readFileSync(globalCanonical, 'utf8') : null,
      projectCanonical: existsSync(projectCanonical) ? readFileSync(projectCanonical, 'utf8') : null,
    }, null, 2));
    await proc.kill();
  }
  throw error;
} finally {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
