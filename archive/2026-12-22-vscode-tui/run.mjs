// Real-Pi TUI acceptance runner driven through the VS Code integrated terminal.
//
// Each case launches an isolated VS Code profile, opens its integrated terminal
// with Ctrl+`, runs the real Pi 1.10.0 interactive TUI in that terminal via
// launch-pi.mjs, and drives it with real keyboard events (Input.dispatchKeyEvent).
// Evidence per case: result.json (checks), screenshots + screen text captures,
// role file / provider audit / session summary / network guard records.
//
// Groups:
//   tools               zh/en role create (seven built-ins), save, restart readback, worker dispatch
//   perm                zh/en permission mode switch cycle + restart readback + unknown-field preservation
//   compact-enhanced    zh enhanced manual/automatic/cancel/failure + recovery
//   compact-native      native Pi manual/automatic/cancel/failure + recovery (no Forge extension)
//
// Usage: node run.mjs --group tools --out archive/.../runs/<stamp>
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VSCodeTerminal } from './vscode-terminal.mjs';

const ARCHIVE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(ARCHIVE, '../..');
const OFFLINE = path.join(REPO, 'tests/offline');
const DIST = path.join(REPO, 'dist/index.js');
const LAUNCHER = path.join(ARCHIVE, 'launch-pi.mjs');
const ACCEPTANCE_PROVIDER = path.join(ARCHIVE, 'acceptance-provider.mjs');
const TODO_PROVIDER = path.join(OFFLINE, 'todo-provider.js');
const NETWORK_GUARD = path.join(OFFLINE, 'network-guard.cjs');
const PI_CMD = process.env.PI_CMD || 'C:/Users/Soren/.pi/agent/bin/pi.cmd';
const INSTALLED_DIST = 'C:/Users/Soren/.pi/agent/npm/node_modules/pi-forge-harness/dist/index.js';

const SEVEN = ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write'];
const ORCHESTRATION = ['Agent', 'get_subagent_result', 'steer_subagent', 'send_subagent_message', 'respond_to_coordinator'];

const delay = ms => new Promise(r => setTimeout(r, ms));
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const jsonl = file => existsSync(file)
  ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  : [];

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    if (statSync(p).isDirectory()) walkFiles(p, out);
    else out.push(p);
  }
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function makeRoot(tag) {
  const root = path.join(os.tmpdir(), `vsc-tui-accept-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  const dirs = {
    root,
    agent: path.join(root, 'agent'),
    work: path.join(root, 'work'),
    sessions: path.join(root, 'sessions'),
    forge: path.join(root, 'forge'),
    tmp: path.join(root, 'tmp'),
    profile: path.join(root, 'profile'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return dirs;
}

function baseEnv(dirs, extra = {}) {
  const guard = NETWORK_GUARD.replaceAll('\\', '/');
  return {
    HOME: dirs.root,
    USERPROFILE: dirs.root,
    APPDATA: dirs.root,
    LOCALAPPDATA: dirs.root,
    TEMP: dirs.tmp,
    TMP: dirs.tmp,
    XDG_CONFIG_HOME: dirs.root,
    XDG_DATA_HOME: dirs.root,
    XDG_STATE_HOME: dirs.root,
    XDG_CACHE_HOME: dirs.root,
    PI_CODING_AGENT_DIR: dirs.agent,
    PI_CODING_AGENT_SESSION_DIR: dirs.sessions,
    PI_FORGE_DATA_DIR: dirs.forge,
    PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: path.join(dirs.root, 'network.jsonl'),
    NODE_OPTIONS: `--require="${guard}"`,
    NO_UPDATE_NOTIFIER: '1',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NPM_CONFIG_OFFLINE: 'true',
    ...extra,
  };
}

function writeScenario(dirs, { args, env, cwd = dirs.work }) {
  const file = path.join(dirs.root, 'scenario.json');
  writeFileSync(file, JSON.stringify({ pi: PI_CMD, cwd, env, args }, null, 2));
  return file;
}

function piArgs(providerPath, { enhanced = false } = {}) {
  return [
    '--offline', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script',
    ...(enhanced ? ['--extension', DIST] : []),
    '--extension', providerPath,
  ];
}

function writeModels(dirs, port) {
  writeFileSync(path.join(dirs.agent, 'models.json'), JSON.stringify({
    providers: {
      'offline-script': {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'offline-only',
        api: 'openai-completions',
        models: [{
          id: 'script', name: 'Script', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1000000, maxTokens: 512,
        }],
      },
    },
  }, null, 2));
}

const isMainPrompt = t => t.includes('script')
  && !/(运行管理|角色池|角色配置|设置与定时任务|权限模式 ·|Settings & schedules|Permission mode ·|Role Pool|Role configuration|Top widget)/.test(t);
const isOverview = lang => lang === 'zh'
  ? t => t.includes('运行管理') && t.includes('角色') && t.includes('设置与定时任务')
  : t => t.includes('Runs') && t.includes('Roles') && t.includes('Settings & schedules');
const rolesCategory = lang => lang === 'zh'
  ? '角色池（查看、编辑、新建）'
  : 'Role Pool (view, edit, create)';
const poolRegex = lang => lang === 'zh' ? /角色池 \(\d+\)/ : /Role Pool \(\d+\)/;
const configTitle = (lang, roleName) => lang === 'zh' ? `角色配置 — ${roleName}` : `Role configuration — ${roleName}`;
const settingsCategoryScreen = lang => lang === 'zh'
  ? t => t.includes('设置与定时任务') && t.includes('定时任务') && t.includes('返回')
  : t => t.includes('Settings & schedules') && t.includes('Schedules') && /Back/.test(t);

async function waitReady(term, relaunch) {
  await term.waitFor(t => {
    if (!t.includes('v1.10.0')) return false;
    if (/Startup is still in progress/i.test(t)) return false;
    if (!/script/i.test(t)) return false;
    if (relaunch) {
      const exitIdx = t.lastIndexOf('[launch-pi] scenario exited');
      if (exitIdx >= 0 && t.lastIndexOf('v1.10.0') <= exitIdx) return false;
    }
    return true;
  }, relaunch ? 'Pi TUI ready (relaunch)' : 'Pi TUI ready', 45000);
  await delay(relaunch ? 2600 : 2100);
}

async function launchPi(term, scenario, { relaunch = false } = {}) {
  await term.type(`node "${LAUNCHER}" "${scenario}"`);
  await term.key('Enter');
  await waitReady(term, relaunch);
}

async function quitPi(term) {
  const count = t => (t.match(/\[launch-pi\] scenario exited/g) || []).length;
  const before = count(await term.screenText());
  await term.type('/quit');
  await term.key('Enter');
  const screen = await term.waitFor(
    t => count(t) > before && /\[launch-pi\] scenario exited code=0\b/.test(t),
    'Pi exit code=0', 25000,
  );
  await delay(450);
  return screen;
}

async function openAgentsOverview(term, lang) {
  await term.type('/agents');
  await term.key('Enter');
  await term.waitFor(isOverview(lang), 'agents overview', 20000);
}

async function capture(term, screensDir, name) {
  await delay(140);
  const text = await term.screenText();
  mkdirSync(screensDir, { recursive: true });
  writeFileSync(path.join(screensDir, `${name}.txt`), text);
  await term.screenshot(path.join(screensDir, `${name}.png`));
  return text;
}

function assertMeta(ctx) {
  const distSha256 = sha256(DIST);
  const installedSha256 = existsSync(INSTALLED_DIST) ? sha256(INSTALLED_DIST) : null;
  ctx.result.distSha256 = distSha256;
  ctx.result.installedSha256 = installedSha256;
  ctx.result.distMatchesInstalled = installedSha256 !== null && distSha256 === installedSha256;
  ctx.check('candidate dist/index.js matches installed 0.6.0 copy', ctx.result.distMatchesInstalled,
    `dist=${distSha256} installed=${installedSha256}`);
}

async function runOneCase({ outDir, name, fn }) {
  const caseDir = path.join(outDir, name);
  rmSync(caseDir, { recursive: true, force: true });
  mkdirSync(caseDir, { recursive: true });
  const screensDir = path.join(caseDir, 'screens');
  mkdirSync(screensDir, { recursive: true });
  const result = { case: name, startedAt: new Date().toISOString(), passed: false, checks: [] };
  let term;
  let dirs;
  const ctx = {
    caseDir,
    screensDir,
    result,
    setTerminal(t) { term = t; },
    setDirs(d) { dirs = d; ctx.dirs = d; },
    check(label, condition, detail = '') {
      const ok = !!condition;
      result.checks.push({ label, ok, ...(detail ? { detail: String(detail).slice(0, 4000) } : {}) });
      if (!ok) throw new Error(`CHECK FAILED: ${label}${detail ? ` — ${String(detail).slice(0, 3500)}` : ''}`);
    },
  };
  try {
    assertMeta(ctx);
    await fn(ctx);
    result.passed = true;
    console.log(`[PASS] ${name} (${result.checks.length} checks)`);
  } catch (error) {
    result.error = String(error?.message ?? error).slice(0, 8000);
    console.error(`[FAIL] ${name}: ${result.error.split('\n')[0]}`);
    try {
      if (term) {
        writeFileSync(path.join(caseDir, 'FAILED.txt'), await term.screenText());
        await term.screenshot(path.join(caseDir, 'FAILED.png'));
      }
    } catch { /* best effort */ }
  } finally {
    try { if (term) await term.close(); } catch { /* best effort */ }
    if (dirs) {
      result.tmpRoot = dirs.root;
      if (result.passed) {
        try { rmSync(dirs.root, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
    result.finishedAt = new Date().toISOString();
    writeFileSync(path.join(caseDir, 'result.json'), JSON.stringify(result, null, 2));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Tools group: role create / save / restart / dispatch, zh + en
// ---------------------------------------------------------------------------
async function createSevenToolsRole(ctx, term, lang, roleName) {
  const { check, screensDir } = ctx;
  const zh = lang === 'zh';
  await openAgentsOverview(term, lang);
  await capture(term, screensDir, `01-overview-${lang}`);

  await term.pickOption(zh ? '角色' : /\bRoles\b/, 'roles category');
  await term.waitFor(t => t.includes(rolesCategory(lang)), 'roles category', 15000);
  await term.pickOption(zh ? '角色池' : 'Role Pool (', 'role pool');
  await term.waitFor(poolRegex(lang), 'role pool', 15000);
  await capture(term, screensDir, `02-pool-initial-${lang}`);

  await term.type('n');
  await term.waitFor(zh ? t => t.includes('创建角色 — 选择范围') : t => t.includes('Create role — choose scope'), 'scope select', 15000);
  await term.pickOption(zh ? '项目（.pi/agents/）' : /Project \(\.pi\/agents\/\)/, 'project scope');
  await term.waitFor(zh ? t => t.includes('新角色名称（必填') : t => t.includes('New role name (required'), 'name prompt', 15000);
  await term.type(roleName);
  await term.key('Enter');
  await term.waitFor(zh ? t => t.includes('描述（必填') : t => t.includes('Description (required'), 'description prompt', 15000);
  await term.type('seven tools fixture');
  await term.key('Enter');
  await term.waitFor(t => t.includes(configTitle(lang, roleName)), 'role config page', 20000);
  await capture(term, screensDir, `03-config-initial-${lang}`);

  await term.pickOption(zh ? /权限[ ·：]+工具/ : /Permissions[ ·:]+Tools/, 'tools picker');
  await term.waitFor(zh
    ? t => t.includes('权限 · 工具') && t.includes('默认 — 所有内置工具')
    : t => t.includes('Permissions · Tools') && t.includes('Default — all built-in tools'), 'tools picker open', 20000);
  await capture(term, screensDir, `04-picker-initial-${lang}`);

  // Rows: 0 default, 1 none, 2 wildcard, then read/bash/edit/write/grep/find/ls.
  for (let i = 0; i < 3; i++) await term.key('ArrowDown');
  await capture(term, screensDir, `05-picker-focus-read-${lang}`);
  for (let i = 0; i < SEVEN.length; i++) {
    await term.key('Space');
    if (i < SEVEN.length - 1) await term.key('ArrowDown');
  }
  const pickerAll = await capture(term, screensDir, `06-picker-all7-${lang}`);
  for (const tool of SEVEN) {
    check(`picker [${lang}] ${tool} checked`, new RegExp(`\\[x\\] ${tool}\\b`).test(pickerAll), pickerAll);
  }
  check(`picker [${lang}] mode rows unchecked`, !/\[x\] (默认|Default|无|None|通配|Wildcard)/.test(pickerAll), pickerAll);

  await term.key('Enter');
  const configSet = await term.waitFor(
    t => t.includes(configTitle(lang, roleName)) && t.includes('bash, edit, find, grep, ls, read, write'),
    'config after tools', 15000,
  );
  await capture(term, screensDir, `07-config-tools-set-${lang}`);
  const configDeclares = configSet.split('\n').some(line =>
    /(权限\s*[·：]\s*工具|Permissions\s*[·:]\s*Tools)/.test(line) && line.includes('bash, edit, find, grep, ls, read, write'));
  check(`config [${lang}] declares seven tools`, configDeclares, configSet);

  await term.pickOption(zh ? '预览并保存' : 'Preview & save', 'open preview');
  const preview = await term.waitFor(
    zh ? t => t.includes(`预览 — create ${roleName}`) : t => t.includes(`Preview — create ${roleName}`),
    'preview page', 20000,
  );
  await capture(term, screensDir, `08-preview-${lang}`);
  check(`preview [${lang}] shows seven declared tools`, preview.includes('bash, edit, find, grep, ls, read, write'), preview);
  check(`preview [${lang}] confirm footer`, /Enter 确认|Enter confirm/.test(preview), preview);

  await term.key('Enter');
  const receipt = await term.waitFor(
    t => /(File: saved|文件：saved)/.test(t) && /(Reload: succeeded|重新加载：succeeded)/.test(t),
    'save receipt', 25000,
  );
  await capture(term, screensDir, `09-receipt-${lang}`);
  check(`receipt [${lang}] reports saved + reload succeeded`, /Operation: create|操作：create/.test(receipt), receipt);

  const roleFile = path.join(ctx.dirs.work, '.pi', 'agents', `${roleName}.md`);
  check(`role file created [${lang}]`, existsSync(roleFile), roleFile);
  const roleText = readFileSync(roleFile, 'utf8');
  copyFileSync(roleFile, path.join(ctx.caseDir, `role-saved-${lang}.md`));
  const fm = roleText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  check(`role file frontmatter [${lang}]`, !!fm, roleText);
  check(`role description [${lang}]`, /^description: seven tools fixture\s*$/m.test(fm[1]), fm[1]);
  const toolsLine = fm[1].split(/\r?\n/).find(l => /^tools:/.test(l));
  check(`role tools key [${lang}]`, !!toolsLine, fm[1]);
  const raw = toolsLine.replace(/^tools:\s*/, '').trim();
  let names = raw.startsWith('[')
    ? raw.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, ''))
    : raw.split(',').map(s => s.trim());
  names = names.filter(Boolean).sort();
  check(`role file has exactly the seven built-ins [${lang}]`, JSON.stringify(names) === JSON.stringify(SEVEN), JSON.stringify(names));
  ctx.result.roleFileSha256 = createHash('sha256').update(roleText).digest('hex');

  await term.pickOption(zh ? '返回角色池' : 'Back to Role Pool', 'back to pool');
  await term.waitFor(poolRegex(lang), 'pool after save', 15000);
  await capture(term, screensDir, `10-pool-after-save-${lang}`);

  // Back to chat: pool q -> roles category -> Esc overview -> Esc prompt.
  await term.type('q');
  await term.waitFor(t => t.includes(rolesCategory(lang)), 'roles category after pool', 15000);
  await term.key('Escape');
  await term.waitFor(isOverview(lang), 'overview after roles', 15000);
  await term.key('Escape');
  await term.waitFor(isMainPrompt, 'main prompt after create', 15000);
}

async function pickPoolRow(term, name) {
  for (let i = 0; i < 12; i++) await term.key('ArrowUp');
  const deadline = Date.now() + 15000;
  for (let i = 0; i < 60; i++) {
    const lines = await term.screenLines();
    const cursor = lines.find(line => /^\s*[→>›]\s/.test(line) && line.includes(name));
    if (cursor) {
      await term.key('Enter');
      return cursor;
    }
    if (Date.now() > deadline) break;
    await term.key('ArrowDown');
    await delay(60);
  }
  throw new Error(`role pool row not found: ${name}\n${(await term.screenLines()).join('\n')}`);
}

async function runToolsCase(ctx, lang) {
  const { check, caseDir, screensDir } = ctx;
  const zh = lang === 'zh';
  const roleName = `tui-seven-${lang}`;
  const dirs = makeRoot(`tools-${lang}`);
  ctx.setDirs(dirs);
  writeFileSync(path.join(dirs.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  writeFileSync(path.join(dirs.agent, 'forgeharness.json'), JSON.stringify({ language: lang, workerExtensions: [] }));
  writeFileSync(path.join(dirs.work, 'seven-proof.txt'), 'SEVEN_PROOF_42\n');
  const port = await freePort();
  writeModels(dirs, port);
  const auditFile = path.join(caseDir, 'provider-audit.jsonl');
  rmSync(auditFile, { force: true });
  const env = baseEnv(dirs, {
    OFFLINE_LOCAL_PORT: String(port),
    PI_INTERACTIVE_PROVIDER_PORT: String(port),
    PI_TUI_SCENARIO: 'SEVEN_TOOLS',
    PI_TUI_LOG: auditFile,
    PI_TUI_WORK: dirs.work,
    PI_TUI_ROLE: roleName,
    PI_TUI_PROVIDER_PORT: String(port),
  });
  const scenario = writeScenario(dirs, {
    args: piArgs(ACCEPTANCE_PROVIDER, { enhanced: true }),
    env,
  });
  const cdpPort = await freePort();
  const term = new VSCodeTerminal({
    tmpDir: dirs.profile, folder: dirs.work, port: cdpPort,
    log: m => { if (process.env.VERBOSE) console.error(`[driver] ${m}`); },
  });
  ctx.setTerminal(term);
  await term.launch();
  await launchPi(term, scenario, { relaunch: false });

  await createSevenToolsRole(ctx, term, lang, roleName);
  await quitPi(term);

  // Restart, reopen the saved role, verify persistence, then dispatch a worker.
  await delay(500);
  await launchPi(term, scenario, { relaunch: true });
  await openAgentsOverview(term, lang);
  await term.pickOption(zh ? '角色' : /\bRoles\b/, 'roles category');
  await term.waitFor(t => t.includes(rolesCategory(lang)), 'roles category (restart)', 15000);
  await term.pickOption(zh ? '角色池' : 'Role Pool (', 'role pool (restart)');
  await term.waitFor(poolRegex(lang), 'role pool (restart)', 15000);
  await capture(term, screensDir, `11-restart-pool-${lang}`);
  await pickPoolRow(term, roleName);
  const reopened = await term.waitFor(
    t => t.includes(configTitle(lang, roleName)) && t.includes('bash, edit, find, grep, ls, read, write'),
    'role config after restart', 20000,
  );
  await capture(term, screensDir, `12-restart-config-${lang}`);
  check(`restart [${lang}] config shows all seven persisted tools`, reopened.includes('bash, edit, find, grep, ls, read, write'), reopened);

  // Back to chat from role config (Esc returns to pool).
  await term.key('Escape');
  await term.waitFor(poolRegex(lang), 'pool after closing config', 15000);
  await term.type('q');
  await term.waitFor(t => t.includes(rolesCategory(lang)), 'roles category before chat', 15000);
  await term.key('Escape');
  await term.waitFor(isOverview(lang), 'overview before chat', 15000);
  await term.key('Escape');
  await term.waitFor(isMainPrompt, 'main prompt before dispatch', 15000);

  // Dispatch the created role through the real Agent tool.
  const promptText = `Use the Agent tool with role ${roleName} to read seven-proof.txt and report.`;
  await term.type(promptText);
  await term.key('Enter');
  const dispatched = await term.waitFor(t => t.includes('SEVEN_TOOLS_DONE'), 'dispatched worker result', 70000);
  await capture(term, screensDir, `13-dispatch-${lang}`);
  check(`dispatch [${lang}] main reply visible`, dispatched.includes('SEVEN_TOOLS_DONE'), dispatched);

  await quitPi(term);

  const roleFile = path.join(dirs.work, '.pi', 'agents', `${roleName}.md`);
  const roleAfter = createHash('sha256').update(readFileSync(roleFile, 'utf8')).digest('hex');
  check(`role file unchanged across restart [${lang}]`, roleAfter === ctx.result.roleFileSha256, `${roleAfter} vs ${ctx.result.roleFileSha256}`);

  // Provider audit: worker tool surface + call sequence.
  const audit = jsonl(auditFile);
  const childEntries = audit.filter(e => e.route === 'child');
  const mainEntries = audit.filter(e => e.route === 'main');
  check(`provider audit [${lang}] has main and child requests`, mainEntries.length >= 2 && childEntries.length >= 2, JSON.stringify(audit));
  check(`provider audit [${lang}] child issued read call`, childEntries.some(e => e.phase === 'issue-call' && e.call?.name === 'read'), JSON.stringify(childEntries));
  const childSurfaces = [...new Set(childEntries.map(e => JSON.stringify([...e.toolNames].sort())))];
  check(`provider audit [${lang}] every child request offers exactly the seven built-ins`,
    childSurfaces.length === 1 && childSurfaces[0] === JSON.stringify(SEVEN), JSON.stringify(childSurfaces));
  for (const e of childEntries) {
    for (const forbidden of ORCHESTRATION) {
      check(`child request [${lang}] excludes ${forbidden}`, !e.toolNames.includes(forbidden), JSON.stringify(e.toolNames));
    }
  }
  check(`provider audit [${lang}] main request offers host default built-ins + Agent`,
    mainEntries.some(e => e.toolNames.includes('Agent') && ['read', 'bash', 'edit', 'write', 'grep', 'find'].every(t => e.toolNames.includes(t))),
    JSON.stringify(mainEntries.map(e => e.toolNames)));
  check(`provider audit [${lang}] main final text issued`, mainEntries.some(e => e.phase === 'final-text'), JSON.stringify(mainEntries));

  // Session evidence: tool calls + read output prove execution.
  const sessionFiles = [...walkFiles(dirs.sessions), ...walkFiles(path.join(dirs.forge, 'sessions'))].filter(f => f.endsWith('.jsonl'));
  const entries = sessionFiles.flatMap(file => jsonl(file));
  const assistantTexts = entries
    .filter(e => e.message?.role === 'assistant')
    .map(e => (e.message.content || []).map(c => c.text ?? '').join(''))
    .filter(Boolean);
  const toolCalls = [];
  const toolResults = [];
  for (const e of entries) {
    const m = e.message;
    if (!m) continue;
    const content = m.content;
    if (m.role === 'toolResult') {
      const text = Array.isArray(content) ? content.map(c => c.text ?? '').join('') : String(content ?? '');
      toolResults.push({ tool: m.toolName, text: text.slice(0, 500) });
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type === 'toolCall' || part?.type === 'tool_call') {
        toolCalls.push({ name: part.name ?? part.toolName, args: part.arguments ?? part.args });
      }
    }
  }
  const allSessionText = JSON.stringify(entries);
  check(`session [${lang}] worker read returned SEVEN_PROOF_42`, toolResults.some(r => r.tool === 'read' && r.text.includes('SEVEN_PROOF_42')), JSON.stringify(toolResults));
  check(`session [${lang}] worker final text recorded`, allSessionText.includes('WORKER_SEVEN_DONE'), assistantTexts);
  check(`session [${lang}] main final text recorded`, allSessionText.includes('SEVEN_TOOLS_DONE'), assistantTexts);
  const readCall = toolCalls.find(c => c.name === 'read');
  check(`session [${lang}] read tool call present`, !!readCall, JSON.stringify(toolCalls));
  writeFileSync(path.join(caseDir, 'session-evidence.json'), JSON.stringify({
    sessionFiles: sessionFiles.map(f => path.basename(f)),
    assistantTexts,
    toolCalls,
    toolResults,
    entryTypes: entries.map(e => e.type + (e.type === 'message' ? ':' + e.message?.role : '')),
  }, null, 2));
  writeFileSync(path.join(caseDir, 'provider-audit-summary.json'), JSON.stringify({
    childToolSurfaces: childSurfaces.map(s => JSON.parse(s)),
    mainToolNames: mainEntries.map(e => e.toolNames),
    audit,
  }, null, 2));

  // Network guard: only the loopback provider port may be reached.
  const netFile = path.join(dirs.root, 'network.jsonl');
  const net = jsonl(netFile);
  check(`network [${lang}] provider loopback requests logged`, net.length > 0 && net.every(e => e.kind === 'allowed-loopback' && Number(e.port) === port), JSON.stringify(net));
  check(`network [${lang}] no blocked egress`, net.every(e => e.kind === 'allowed-loopback'), JSON.stringify(net));
  writeFileSync(path.join(caseDir, 'network-summary.json'), JSON.stringify({ port, entries: net }, null, 2));
}

// ---------------------------------------------------------------------------
// Permission group: mode cycles + restart readback, zh + en
// ---------------------------------------------------------------------------
async function openPermissionMenu(ctx, term, lang) {
  const zh = lang === 'zh';
  const { screensDir } = ctx;
  await openAgentsOverview(term, lang);
  await term.pickOption(zh ? '设置与定时任务' : /Settings & schedules/, 'settings category');
  await term.waitFor(settingsCategoryScreen(lang), 'settings category screen', 15000);
  await term.pickOption(zh ? '设置' : 'Settings', 'settings menu');
  await term.waitFor(zh ? t => t.includes('权限模式（当前：') : t => t.includes('Permission mode (current:'), 'settings menu', 20000);
  await term.pickOption(zh ? /权限模式（当前/ : /Permission mode \(current/, 'permission mode entry');
  const menu = await term.waitFor(
    zh
      ? t => t.includes('权限模式 ·') && t.includes('清除会话授权')
      : t => t.includes('Permission mode ·') && t.includes('Clear session grants'),
    'permission mode menu', 20000,
  );
  await capture(term, screensDir, `01-perm-menu-initial-${lang}`);
  return menu;
}

async function closePermissionMenus(term, lang) {
  await term.key('Escape');
  await term.waitFor(settingsCategoryScreen(lang), 'settings category after permission menu', 15000);
  await term.key('Escape');
  await term.waitFor(isOverview(lang), 'overview after settings', 15000);
  await term.key('Escape');
  await term.waitFor(isMainPrompt, 'main prompt after permission menus', 15000);
}

async function runPermissionCase(ctx, lang) {
  const { check, caseDir, screensDir } = ctx;
  const zh = lang === 'zh';
  const dirs = makeRoot(`perm-${lang}`);
  ctx.setDirs(dirs);
  const forgeFile = path.join(dirs.agent, 'forgeharness.json');
  writeFileSync(path.join(dirs.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  writeFileSync(forgeFile, JSON.stringify({
    language: lang,
    workerExtensions: [],
    unknownTopLevel: { keep: true },
  }));
  const port = await freePort();
  writeModels(dirs, port);
  const auditFile = path.join(caseDir, 'provider-audit.jsonl');
  rmSync(auditFile, { force: true });
  const env = baseEnv(dirs, {
    OFFLINE_LOCAL_PORT: String(port),
    PI_INTERACTIVE_PROVIDER_PORT: String(port),
    PI_TUI_SCENARIO: 'NONE',
    PI_TUI_LOG: auditFile,
    PI_TUI_WORK: dirs.work,
    PI_TUI_ROLE: '',
    PI_TUI_PROVIDER_PORT: String(port),
  });
  const scenario = writeScenario(dirs, {
    args: piArgs(ACCEPTANCE_PROVIDER, { enhanced: true }),
    env,
  });
  const cdpPort = await freePort();
  const term = new VSCodeTerminal({
    tmpDir: dirs.profile, folder: dirs.work, port: cdpPort,
    log: m => { if (process.env.VERBOSE) console.error(`[driver] ${m}`); },
  });
  ctx.setTerminal(term);
  await term.launch();
  await launchPi(term, scenario, { relaunch: false });

  const readForge = () => JSON.parse(readFileSync(forgeFile, 'utf8'));
  const labels = {
    standard: zh ? '标准 — 普通外部访问' : 'Standard — ask for every ordinary external access',
    session: zh ? '会话信任 — 相同范围每次会话只问一次' : 'Session trust — same scope is asked once per session',
    readOnly: zh ? '自动批准只读操作 — Forge 外部搜索可能读取敏感文件（同 YOLO）' : 'Auto-approve read-only — Forge external search may read sensitive files (as YOLO)',
    yolo: zh ? 'YOLO — 自动批准 Forge 外部搜索；可能读取敏感文件（同自动只读）' : 'YOLO — auto-approve Forge external search; may read sensitive files (as read-only)',
  };
  const pickRegex = {
    standard: zh ? /标准 — 普通外部访问/ : /Standard — ask for every ordinary external access/,
    session: zh ? /会话信任 — 相同范围/ : /Session trust — same scope/,
    readOnly: zh ? /自动批准只读操作 —/ : /Auto-approve read-only —/,
    yolo: zh ? /YOLO — 自动批准/ : /YOLO — auto-approve/,
  };
  const scopeNote = zh
    ? '权限模式已设为'
    : 'Permission mode set to';

  const initial = await openPermissionMenu(ctx, term, lang);
  for (const [mode, label] of Object.entries(labels)) {
    check(`menu [${lang}] lists ${mode}`, initial.includes(label), initial);
  }
  check(`menu [${lang}] lists clear session grants`, zh ? initial.includes('清除会话授权') : initial.includes('Clear session grants'), initial);
  check(`menu [${lang}] initial current marker is standard`,
    initial.split('\n').some(l => l.includes(labels.standard) && /◀\s*(当前|current)/.test(l)), initial);

  const sequence = ['session', 'readOnly', 'yolo', 'standard', 'yolo'];
  for (const mode of sequence) {
    await term.pickOption(pickRegex[mode], `pick ${mode}`);
    await term.waitFor(() => readForge().permissionMode === mode, `forgeharness permissionMode=${mode}`, 12000, 80);
    const notify = await term.waitFor(
      t => t.includes(`${scopeNote} ${mode}`),
      `notify ${mode}`, 8000, 80,
    );
    const after = readForge();
    check(`save [${lang}] ${mode} persisted`, after.permissionMode === mode, JSON.stringify(after));
    check(`save [${lang}] ${mode} keeps language`, after.language === lang, JSON.stringify(after));
    check(`save [${lang}] ${mode} preserves unknown field`, after.unknownTopLevel?.keep === true, JSON.stringify(after));
    check(`save [${lang}] ${mode} notification shown`, notify.includes(`${scopeNote} ${mode}`), notify);
    check(`menu [${lang}] ${mode} marked current`,
      notify.split('\n').some(l => l.includes(labels[mode]) && /◀\s*(当前|current)/.test(l)), notify);
    await capture(term, screensDir, `02-mode-${mode}-${lang}`);
  }

  await closePermissionMenus(term, lang);
  await quitPi(term);

  await delay(500);
  await launchPi(term, scenario, { relaunch: true });
  const restarted = await openPermissionMenu(ctx, term, lang);
  await capture(term, screensDir, `03-restart-menu-${lang}`);
  const persisted = readForge();
  check(`restart [${lang}] file still yolo`, persisted.permissionMode === 'yolo', JSON.stringify(persisted));
  check(`restart [${lang}] unknown field preserved`, persisted.unknownTopLevel?.keep === true, JSON.stringify(persisted));
  check(`restart [${lang}] language preserved`, persisted.language === lang, JSON.stringify(persisted));
  check(`restart [${lang}] yolo marked current`,
    restarted.split('\n').some(l => l.includes(labels.yolo) && /◀\s*(当前|current)/.test(l)), restarted);
  check(`restart [${lang}] standard not marked current`,
    !restarted.split('\n').some(l => l.includes(labels.standard) && /◀\s*(当前|current)/.test(l)), restarted);

  await closePermissionMenus(term, lang);
  await quitPi(term);

  const audit = jsonl(auditFile);
  check(`provider audit [${lang}] zero model requests`, audit.length === 0, JSON.stringify(audit));
  const netFile = path.join(dirs.root, 'network.jsonl');
  const net = jsonl(netFile);
  check(`network [${lang}] zero outbound attempts`, net.length === 0, JSON.stringify(net));
  copyFileSync(forgeFile, path.join(caseDir, `forgeharness-final-${lang}.json`));
}

// ---------------------------------------------------------------------------
// Compaction group: enhanced and native manual/automatic/cancel/failure
// ---------------------------------------------------------------------------
async function runCompactCase(ctx, { variant, mode }) {
  const { check, caseDir, screensDir } = ctx;
  const enhanced = variant === 'enhanced';
  const dirs = makeRoot(`compact-${variant}-${mode}`);
  ctx.setDirs(dirs);
  const facts = Object.fromEntries('goal constraints decisions completed inProgress blockers evidence files next unanswered'
    .split(' ').map(k => [k, 'SUMMARY_503']));
  const summaryCalls = enhanced || mode === 'cancel' || mode === 'failure' ? 1 : 2;
  const summaryEntry = enhanced
    ? {
        text: JSON.stringify(facts),
        ...(mode === 'cancel' ? { delay: 4500 } : {}),
        ...(mode === 'failure' ? { fail: true } : {}),
      }
    : {
        text: 'SUMMARY_503',
        ...(mode === 'cancel' ? { delay: 4500 } : {}),
        ...(mode === 'failure' ? { fail: true } : {}),
      };
  const script = [
    { text: 'FIRST_ANSWER_ONE', input: 100 },
    { text: 'SECOND_ANSWER_TWO', input: mode === 'automatic' ? 990000 : 100 },
    ...Array.from({ length: summaryCalls }, () => summaryEntry),
    { text: 'RECOVERED' },
  ];
  const scriptFile = path.join(dirs.root, 'script.json');
  writeFileSync(scriptFile, JSON.stringify(script));
  writeFileSync(path.join(dirs.agent, 'settings.json'), JSON.stringify({
    defaultProjectTrust: 'always',
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 },
  }));
  if (enhanced) {
    writeFileSync(path.join(dirs.agent, 'forgeharness.json'), JSON.stringify({
      language: 'zh',
      compaction: { reuseCache: false },
    }));
  }
  const providerLog = path.join(caseDir, 'provider.jsonl');
  rmSync(providerLog, { force: true });
  const env = baseEnv(dirs, {
    OFFLINE_COMPACT_MATRIX: '1',
    OFFLINE_COMPACT_CAPTURE: '1',
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_PROVIDER_LOG: providerLog,
    OFFLINE_TURN_FILE: path.join(dirs.root, 'turn.txt'),
  });
  const scenario = writeScenario(dirs, {
    args: piArgs(TODO_PROVIDER, { enhanced }),
    env,
  });
  const cdpPort = await freePort();
  const term = new VSCodeTerminal({
    tmpDir: dirs.profile, folder: dirs.work, port: cdpPort,
    log: m => { if (process.env.VERBOSE) console.error(`[driver] ${m}`); },
  });
  ctx.setTerminal(term);
  await term.launch();
  await launchPi(term, scenario, { relaunch: false });

  const sendPrompt = async (text, expect, label) => {
    await term.type(text);
    await term.key('Enter');
    await term.waitFor(t => t.includes(expect), label, 30000);
    await delay(350);
  };

  await sendPrompt('ORIGINAL_325', 'FIRST_ANSWER_ONE', 'first answer');
  await capture(term, screensDir, `01-first-${variant}-${mode}`);
  await sendPrompt('recent', 'SECOND_ANSWER_TWO', 'second answer');
  await capture(term, screensDir, `02-before-${variant}-${mode}`);

  if (mode === 'manual') {
    await term.type('/compact');
    await term.key('Enter');
    const compacted = await term.waitFor(t => t.includes('Compacted from'), 'manual compaction committed', 25000);
    await capture(term, screensDir, `03-compacted-${variant}-${mode}`);
    check(`manual [${variant}] TUI reports compacted`, compacted.includes('Compacted from'), compacted);
  } else if (mode === 'automatic') {
    const compacted = await term.waitFor(t => t.includes('Compacted from'), 'automatic compaction committed', 30000);
    await capture(term, screensDir, `03-auto-compacted-${variant}-${mode}`);
    check(`automatic [${variant}] TUI reports compacted`, compacted.includes('Compacted from'), compacted);
  } else if (mode === 'cancel') {
    await term.type('/compact');
    await term.key('Enter');
    await term.waitFor(t => /Compacting/i.test(t), 'compaction in progress indicator', 15000);
    await capture(term, screensDir, `03-compacting-${variant}-${mode}`);
    await term.key('Escape');
    const cancelled = await term.waitFor(t => /Compaction cancelled/i.test(t), 'compaction cancelled notice', 12000);
    await capture(term, screensDir, `04-cancelled-${variant}-${mode}`);
    check(`cancel [${variant}] cancelled notice visible`, /Compaction cancelled|Error:/i.test(cancelled), cancelled);
    await delay(5200); // let the delayed provider response arrive after cancel
    const late = await capture(term, screensDir, `05-after-late-${variant}-${mode}`);
    check(`cancel [${variant}] late response did not commit compaction`,
      !/Compacted from/.test(late) && !/\[compaction\]/.test(late), late);
  } else if (mode === 'failure') {
    await term.type('/compact');
    await term.key('Enter');
    const failed = await term.waitFor(
      t => !/Compacting context/i.test(t) && /Context summary failed|FIXTURE_SUMMARY_ERROR|Compaction cancelled|failed|Error:/i.test(t),
      'compaction failure notice', 25000,
    );
    await capture(term, screensDir, `03-failed-${variant}-${mode}`);
    check(`failure [${variant}] failure notice visible`, /Error:|failed|FIXTURE_SUMMARY_ERROR|Context summary failed/i.test(failed), failed);
  }

  await sendPrompt('continue', 'RECOVERED', 'recovered reply');
  await capture(term, screensDir, `04-recovered-${variant}-${mode}`);
  await quitPi(term);

  const sessionFiles = walkFiles(dirs.sessions).filter(f => f.endsWith('.jsonl'));
  const entries = sessionFiles.flatMap(file => jsonl(file));
  const compactions = entries.filter(e => e.type === 'compaction');
  const success = mode === 'manual' || mode === 'automatic';
  check(`session [${variant}/${mode}] compaction entries = ${success ? 1 : 0}`,
    compactions.length === (success ? 1 : 0), JSON.stringify(compactions.map(e => ({ summary: e.summary?.slice(0, 60), details: e.details }))));
  if (success) {
    const comp = compactions[0];
    const anchors = comp.details?.anchors;
    if (enhanced) {
      check(`session [${variant}/${mode}] enhanced anchors present`, Array.isArray(anchors) && anchors.length > 0, JSON.stringify(comp.details));
      check(`session [${variant}/${mode}] enhanced structured summary`,
        typeof comp.summary === 'string' && comp.summary.includes('## goal') && comp.summary.includes('SUMMARY_503'),
        comp.summary?.slice(0, 300));
    } else {
      check(`session [${variant}/${mode}] native has no structured anchors`,
        !Array.isArray(anchors) || anchors.length === 0, JSON.stringify(comp.details));
      check(`session [${variant}/${mode}] native summary recorded`,
        typeof comp.summary === 'string' && comp.summary.includes('SUMMARY_503'), comp.summary?.slice(0, 300));
    }
  }
  const assistantTexts = entries
    .filter(e => e.message?.role === 'assistant')
    .map(e => (e.message.content || []).map(c => c.text ?? '').join(''))
    .filter(Boolean);
  for (const expected of ['FIRST_ANSWER_ONE', 'SECOND_ANSWER_TWO', 'RECOVERED']) {
    check(`session [${variant}/${mode}] assistant text ${expected}`, assistantTexts.some(t => t.includes(expected)), JSON.stringify(assistantTexts));
  }

  const log = jsonl(providerLog);
  const expectedTurns = enhanced ? 4 : (success ? 5 : 4);
  check(`provider log [${variant}/${mode}] turns = ${expectedTurns}`, log.length === expectedTurns, JSON.stringify(log));
  const last = log.at(-1);
  if (success) {
    check(`provider log [${variant}/${mode}] post-compaction request uses summary`,
      last?.summary === true && last?.original === false, JSON.stringify(last));
  } else {
    check(`provider log [${variant}/${mode}] post-cancel/failure request keeps original`,
      last?.original === true && last?.summary === false, JSON.stringify(last));
  }

  const netFile = path.join(dirs.root, 'network.jsonl');
  const net = jsonl(netFile);
  check(`network [${variant}/${mode}] zero outbound attempts`, net.length === 0, JSON.stringify(net));
  writeFileSync(path.join(caseDir, 'session-evidence.json'), JSON.stringify({
    entries: entries.map(e => e.type + (e.type === 'message' ? ':' + e.message?.role : '')),
    compactionCount: compactions.length,
    compactions: compactions.map(e => ({
      summaryHead: e.summary?.slice(0, 200),
      anchors: Array.isArray(e.details?.anchors) ? e.details.anchors.length : 0,
      tokensBefore: e.tokensBefore,
    })),
    assistantTexts,
    providerLog: log,
    networkAttempts: net,
  }, null, 2));
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------
const GROUPS = {
  tools: [
    ['tools-zh', ctx => runToolsCase(ctx, 'zh')],
    ['tools-en', ctx => runToolsCase(ctx, 'en')],
  ],
  perm: [
    ['perm-zh', ctx => runPermissionCase(ctx, 'zh')],
    ['perm-en', ctx => runPermissionCase(ctx, 'en')],
  ],
  'compact-enhanced': ['manual', 'automatic', 'cancel', 'failure'].map(mode => [
    `compact-enhanced-${mode}`, ctx => runCompactCase(ctx, { variant: 'enhanced', mode }),
  ]),
  'compact-native': ['manual', 'automatic', 'cancel', 'failure'].map(mode => [
    `compact-native-${mode}`, ctx => runCompactCase(ctx, { variant: 'native', mode }),
  ]),
};

const args = process.argv.slice(2);
const selectedGroups = [];
let outDir = path.join(ARCHIVE, 'runs', new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-'));
for (const arg of args) {
  if (arg.startsWith('--group=')) selectedGroups.push(...arg.slice(8).split(',').filter(Boolean));
  else if (arg.startsWith('--out=')) outDir = path.resolve(REPO, arg.slice(6));
  else if (arg === '--all') selectedGroups.push(...Object.keys(GROUPS));
  else if (!arg.startsWith('--')) selectedGroups.push(arg);
}
if (!selectedGroups.length) selectedGroups.push(...Object.keys(GROUPS));
outDir = path.resolve(outDir);
mkdirSync(outDir, { recursive: true });

const overall = {
  startedAt: new Date().toISOString(),
  outDir,
  distSha256: sha256(DIST),
  installedSha256: existsSync(INSTALLED_DIST) ? sha256(INSTALLED_DIST) : null,
  groups: {},
};
let allPassed = true;
for (const group of selectedGroups) {
  if (!GROUPS[group]) {
    console.error(`unknown group: ${group}`);
    process.exit(2);
  }
  const groupResults = [];
  console.log(`\n=== group ${group} ===`);
  for (const [name, fn] of GROUPS[group]) {
    const res = await runOneCase({ outDir, name, fn });
    groupResults.push({ name: res.case, passed: res.passed, error: res.error, checks: res.checks.length, tmpRoot: res.passed ? undefined : res.tmpRoot });
    if (!res.passed) allPassed = false;
  }
  const groupPassed = groupResults.every(r => r.passed);
  overall.groups[group] = { passed: groupPassed, cases: groupResults };
  writeFileSync(path.join(outDir, `group-${group}.json`), JSON.stringify({ group, passed: groupPassed, cases: groupResults }, null, 2));
  if (!groupPassed) allPassed = false;
  console.log(`=== group ${group}: ${groupPassed ? 'PASS' : 'FAIL'} ===`);
}
overall.finishedAt = new Date().toISOString();
overall.passed = allPassed;
const summaryFile = path.join(outDir, 'summary.json');
const previous = existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, 'utf8')) : { groups: {} };
writeFileSync(summaryFile, JSON.stringify({
  ...overall,
  groups: { ...(previous.groups ?? {}), ...overall.groups },
}, null, 2));
console.log(`\nEvidence: ${outDir}\nOverall: ${allPassed ? 'PASS' : 'FAIL'}`);
process.exit(allPassed ? 0 : 1);
