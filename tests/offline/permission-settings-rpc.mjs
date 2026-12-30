import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import {
  defaultPi,
  offlineDir,
  spawnPiRpc,
  assertOverviewPayload,
} from './rpc-harness.mjs';

const pi = defaultPi;
const extension = process.env.PI_FORGE_DIST ? path.resolve(process.env.PI_FORGE_DIST) : path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'todo-provider.js');
const root = mkdtempSync(path.join(tmpdir(), 'permission-rpc-'));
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
const versions = checkVersions(pi, env, path.join(root, 'coverage'));
const rpcArgs = [
  '--mode', 'rpc', '--offline', '--approve', '--no-session',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
  '--no-context-files', '--no-builtin-tools',
  '--provider', 'offline-script', '--model', 'script',
  '--extension', providerExtension, '--extension', extension,
];

const config = path.join(agentDir, 'forgeharness.json');
writeFileSync(config, JSON.stringify({ keep: 42 }));
const results = [];
try {
  for (const [current, next] of [['standard', 'readOnly'], ['readOnly', 'yolo'], ['yolo', 'standard'], ['standard', null]]) {
    writeFileSync(config, JSON.stringify({ keep: 42, permission: { version: 2, global: current } }));
    const proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: `permissions-${current}` });
    const select = () => proc.waitUi('select');
    const pick = (event, value) => {
      assert(event.options.includes(value), JSON.stringify(event));
      proc.respond(event, { value });
    };
    try {
      const before = readFileSync(config);
      proc.send({ type: 'prompt', id: 'settings', message: '/agents' });
      const overview = await select();
      assertOverviewPayload(overview);
      pick(overview, 'Settings & schedules');
      pick(await select(), 'Settings');
      pick(await select(), 'Permissions & access control (session / trusted project / global)');
      const effectiveLabel = current === 'standard' ? 'standard' : current === 'readOnly' ? 'auto-approve read-only' : 'YOLO';
      pick(await select(), `Permission mode (effective: ${effectiveLabel} · from global default)`);
      let menu = await select();
      assert.match(menu.title, /Permission mode/);
      assert(menu.options.some(label => label.startsWith('Session override')));
      const globalEntry = menu.options.find(label => label.startsWith('Global default'));
      assert(globalEntry, JSON.stringify(menu.options));
      pick(menu, globalEntry);
      menu = await select();
      const modes = ['standard', 'readOnly', 'yolo'];
      const index = next === 'session' ? -1 : modes.indexOf(next);
      if (next && index >= 0) {
        pick(menu, menu.options[index]);
        menu = await select();
        assert.match(menu.title, /Permission mode/);
        const saved = JSON.parse(readFileSync(config, 'utf8'));
        assert.equal(saved.permission.global, next);
        assert.equal(saved.permissionMode, undefined);
      } else {
        proc.respond(menu, { cancelled: true });
        menu = await select();
        assert(before.equals(readFileSync(config)));
      }
      proc.respond(menu, { cancelled: true });
      proc.respond(await select(), { cancelled: true });
      proc.respond(await select(), { cancelled: true });
      proc.respond(await select(), { cancelled: true });
      proc.respond(await select(), { cancelled: true });
      assert((await proc.waitResponse('settings')).success);
      assert.deepEqual(proc.extensionErrors(), []);
      results.push({ current, next });
    } finally { assert.equal(await proc.stop(), 0); }
  }
  if (process.argv.includes('--compaction')) for (const change of [true, false]) {
    const proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'compaction-settings' });
    const select = () => proc.waitUi('select');
    const pick = (event, value) => { assert(event.options.includes(value), JSON.stringify(event)); proc.respond(event, { value }); };
    try {
      proc.send({ type: 'prompt', id: 'settings', message: '/agents' });
      pick(await select(), 'Settings & schedules'); pick(await select(), 'Settings'); pick(await select(), 'Context compaction (global)');
      let menu = await select();
      assert.match(menu.title, /Auto compaction/);
      if (change) {
        pick(menu, menu.options.find(o => o.startsWith('Trigger strategy')));
        const options = await select(); assert.equal(options.options.length, 2);
        pick(options, options.options.find(o => o.startsWith('Percent')));
        menu = await select();
      }
      assert(menu.options.some(o => o.includes('88%')), JSON.stringify(menu));
      const saved = JSON.parse(readFileSync(config, 'utf8'));
      assert.equal(saved.compaction.strategy, 'percent'); assert.equal(saved.permissionMode, undefined); assert.equal(saved.keep, 42);
      proc.respond(menu, { cancelled: true }); pick(await select(), 'Back'); proc.respond(await select(), { cancelled: true });
      assert((await proc.waitResponse('settings')).success); assert.deepEqual(proc.extensionErrors(), []);
      results.push({ change, strategy: saved.compaction.strategy });
    } finally { assert.equal(await proc.stop(), 0); }
  }
  assert.deepEqual(readJsonl(providerLog), []);
  assert.deepEqual(readJsonl(fsState.networkLog), []);
  console.log(JSON.stringify({ versions, results, providerTurns: 0, network: 0 }));

  // --acceptance: real Pi RPC dual-project / dual-session / Worker / three-mode
  // matrix plus YOLO zero-confirm and non-YOLO per-run background confirmation.
  if (process.argv.includes('--acceptance')) {
    const matrixRoot = mkdtempSync(path.join(tmpdir(), 'permission-acceptance-'));
    const agentDir = path.join(matrixRoot, 'agent');
    mkdirSync(agentDir, { recursive: true });
    const globalConfig = path.join(agentDir, 'forgeharness.json');
    writeFileSync(globalConfig, JSON.stringify({ permission: { version: 2, global: 'standard' } }));
    const pick = (proc, event, value) => {
      assert(event.options.includes(value), `${event.title}: missing ${value} in ${JSON.stringify(event.options)}`);
      proc.respond(event, { value });
    };
    const waitSelectFrom = async (proc, from) => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        for (let i = from; i < proc.records.length; i++) {
          const e = proc.records[i];
          if (e.type === 'extension_ui_request' && e.method === 'select') return { event: e, index: i };
        }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      throw new Error(`${proc.child.pid}: timeout waiting for ui select from ${from}`);
    };
    const makeProject = (name) => {
      const dir = path.join(matrixRoot, name), projectWork = path.join(dir, 'work');
      mkdirSync(projectWork, { recursive: true });
      writeFileSync(path.join(projectWork, 'seed.txt'), `seed-${name}\n`);
      const isolated = createIsolatedEnv(dir, {
        extra: {
          PI_CODING_AGENT_DIR: agentDir,
          PI_CODING_AGENT_SESSION_DIR: path.join(dir, 'sessions'),
          OFFLINE_SCRIPT_FILE: path.join(dir, 'script.json'),
          OFFLINE_PROVIDER_LOG: path.join(dir, 'provider.jsonl'),
          OPENCODE_CUA_DRIVER_CMD: path.join(dir, 'missing-driver.exe'),
        },
      });
      const proc = spawnPiRpc({
        pi, env: isolated.env, cwd: projectWork, label: `acceptance-${name}`,
        args: [
          '--mode', 'rpc', '--offline', '--approve', '--no-extensions', '--no-mcp',
          '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
          '--provider', 'offline-script', '--model', 'script',
          '--extension', providerExtension, '--extension', extension,
        ],
      });
      return { name, dir, work: projectWork, proc };
    };
    const openPermissionMenu = async (proc) => {
      let idx = proc.records.length;
      proc.send({ type: 'prompt', id: 'menu', message: '/agents' });
      const select = async () => { const s = await waitSelectFrom(proc, idx); idx = s.index + 1; return s.event; };
      pick(proc, await select(), 'Settings & schedules');
      pick(proc, await select(), 'Settings');
      pick(proc, await select(), 'Permissions & access control (session / trusted project / global)');
      const permEntry = await select();
      pick(proc, permEntry, permEntry.options.find(o => o.startsWith('Permission mode (effective:')));
      return await select();
    };
    const closePermissionMenu = async (proc, menu) => {
      let idx = proc.records.length;
      proc.respond(menu, { cancelled: true });
      for (let i = 0; i < 4; i++) {
        const s = await waitSelectFrom(proc, idx);
        idx = s.index + 1;
        proc.respond(s.event, { cancelled: true });
      }
      return await proc.waitResponse('menu');
    };
    const effectiveMode = async (proc) => {
      const menu = await openPermissionMenu(proc);
      const title = menu.title;
      await closePermissionMenu(proc, menu);
      return title;
    };
    const setScope = async (proc, scope, target) => {
      const menu = await openPermissionMenu(proc);
      const entry = menu.options.find(o => o.startsWith(scope));
      assert(entry, `${scope} not in ${JSON.stringify(menu.options)}`);
      let idx = proc.records.length;
      if (scope === 'Session approval memory') {
        pick(proc, menu, entry);
        const s = await waitSelectFrom(proc, idx);
        await closePermissionMenu(proc, s.event);
        return s.event.title;
      }
      pick(proc, menu, entry);
      let s = await waitSelectFrom(proc, idx); idx = s.index + 1;
      const chosen = s.event.options.find(o => o.startsWith(target) || o === target);
      assert(chosen, `${target} not in ${JSON.stringify(s.event.options)}`);
      pick(proc, s.event, chosen);
      s = await waitSelectFrom(proc, idx);
      await closePermissionMenu(proc, s.event);
      return s.event.title;
    };
    const runTools = async (project, id, turns) => {
      writeFileSync(path.join(project.dir, 'script.json'), JSON.stringify(turns));
      const start = project.proc.records.length;
      project.proc.send({ type: 'prompt', id, message: 'run fixture tools' });
      const deadline = Date.now() + 40000;
      while (Date.now() < deadline) {
        const all = project.proc.records.slice(start);
        if (all.some(e => e.type === 'agent_settled')) break;
        for (const e of all.filter(x => x.type === 'extension_ui_request')) {
          if (e._handled) continue;
          e._handled = true;
          project.proc.respond(e, e.method === 'confirm' ? { confirmed: false } : { cancelled: true });
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const all = project.proc.records.slice(start);
      assert(all.some(e => e.type === 'agent_settled'), `${project.name}/${id}: no agent_settled`);
      return {
        confirms: all.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm').map(e => e.title),
        calls: all.filter(e => e.type === 'tool_execution_end').map(e => ({ name: e.toolName, isError: e.isError })),
      };
    };
    const newSession = async (project) => {
      const start = project.proc.records.length;
      project.proc.send({ type: 'new_session' });
      await project.proc.waitRecordFrom(start, e => e.type === 'response' && e.command === 'new_session', 'new_session', { timeout: 10000 });
    };
    const toolTurns = [
      { calls: [{ name: 'write', args: { path: 'out.txt', content: 'w1' } }] },
      { calls: [{ name: 'bash', args: { command: 'echo fg' } }] },
      { calls: [{ name: 'bash', args: { command: 'npm test', run_in_background: true } }] },
      { calls: [{ name: 'Agent', args: { description: 'w1', prompt: 'Read seed.txt', subagent_type: 'explore', run_in_background: true } }] },
      { text: 'done' },
    ];
    const matrix = [];
    let A, B;
    try {
      A = makeProject('projA'); B = makeProject('projB');
      assert.match(await effectiveMode(A.proc), /effective: standard \(from global default\)/);
      assert.match(await effectiveMode(B.proc), /effective: standard \(from global default\)/);
      const projectHeader = await setScope(A.proc, 'Trusted project override', 'YOLO');
      assert.match(projectHeader, /effective: YOLO \(from trusted project\)/);
      assert.match(await effectiveMode(B.proc), /effective: standard \(from global default\)/);
      const aYolo = await runTools(A, 'a-yolo', toolTurns);
      assert.deepEqual(aYolo.confirms, []);
      assert(aYolo.calls.every(c => !c.isError), JSON.stringify(aYolo.calls));
      matrix.push({ cell: 'projectA=yolo (2 sessions + Worker)', confirms: 0, calls: aYolo.calls.length });

      await newSession(A);
      assert.match(await effectiveMode(A.proc), /effective: YOLO \(from trusted project\)/);
      const a1Ro = await setScope(A.proc, 'Session override', 'auto-approve read-only');
      assert.match(a1Ro, /effective: auto-approve read-only \(from current session\)/);
      const a1RoRun = await runTools(A, 'a1-readonly', toolTurns);
      assert.equal(a1RoRun.confirms.length, 2);
      assert.deepEqual(a1RoRun.calls.map(c => c.isError), [true, true, true, false]);
      matrix.push({ cell: 'sessionA1=readOnly', confirms: 2, calls: a1RoRun.calls });

      const globalHeader = await setScope(B.proc, 'Global default', 'YOLO');
      assert.match(globalHeader, /effective: YOLO \(from global default\)/);
      assert.match(await effectiveMode(A.proc), /effective: auto-approve read-only \(from current session\)/);
      const bYolo = await runTools(B, 'b-global-yolo', toolTurns);
      assert.deepEqual(bYolo.confirms, []);
      assert(bYolo.calls.every(c => !c.isError), JSON.stringify(bYolo.calls));
      matrix.push({ cell: 'global=yolo (projectB)', confirms: 0, calls: bYolo.calls.length });

      await newSession(B);
      assert.match(await effectiveMode(B.proc), /effective: YOLO \(from global default\)/);
      const b1Std = await setScope(B.proc, 'Session override', 'standard');
      assert.match(b1Std, /effective: standard \(from current session\)/);
      const b1StdRun = await runTools(B, 'b1-standard', toolTurns);
      assert.equal(b1StdRun.confirms.length, 2);
      assert.deepEqual(b1StdRun.calls.map(c => c.isError), [false, false, true, false]);
      assert.match(await setScope(B.proc, 'Session approval memory', 'on'), /memory: on/);
      assert.match(await setScope(B.proc, 'Session approval memory', 'off'), /memory: off/);
      matrix.push({ cell: 'sessionB1=standard + memory toggle', confirms: 2, calls: b1StdRun.calls });
      console.log(JSON.stringify({ acceptance: { projects: 2, sessionsPerProject: 2, modes: ['standard', 'readOnly', 'yolo'], matrix, config: readFileSync(globalConfig, 'utf8') } }));
    } finally {
      for (const project of [A, B]) if (project) assert.equal(await project.proc.stop(), 0);
      rmSync(matrixRoot, { recursive: true, force: true });
    }
  }
} finally { rmSync(root, { recursive: true, force: true }); }
