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
  for (const [current, next] of [['standard', 'session'], ['session', 'readOnly'], ['readOnly', 'yolo'], ['yolo', 'standard'], ['standard', null]]) {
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
      pick(await select(), `Permission mode (current: ${current})`);
      let menu = await select();
      assert.match(menu.title, /All projects and future sessions/);
      const modes = ['standard', 'session', 'readOnly', 'yolo'];
      assert.match(menu.options[modes.indexOf(current)], /current/);
      if (next) {
        pick(menu, menu.options[modes.indexOf(next)]);
        menu = await select();
        assert.match(menu.options[modes.indexOf(next)], /current/);
        assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { keep: 42, permissionMode: next });
      } else {
        pick(menu, menu.options.find(label => label.includes('Clear session grants')));
        menu = await select();
        assert(before.equals(readFileSync(config)));
      }
      proc.respond(menu, { cancelled: true });
      pick(await select(), 'Back');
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
      pick(await select(), 'Settings & schedules'); pick(await select(), 'Settings'); pick(await select(), 'Context compaction');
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
      assert.equal(saved.compaction.strategy, 'percent'); assert.equal(saved.permissionMode, 'standard'); assert.equal(saved.keep, 42);
      proc.respond(menu, { cancelled: true }); pick(await select(), 'Back'); proc.respond(await select(), { cancelled: true });
      assert((await proc.waitResponse('settings')).success); assert.deepEqual(proc.extensionErrors(), []);
      results.push({ change, strategy: saved.compaction.strategy });
    } finally { assert.equal(await proc.stop(), 0); }
  }
  assert.deepEqual(readJsonl(providerLog), []);
  assert.deepEqual(readJsonl(fsState.networkLog), []);
  console.log(JSON.stringify({ versions, results, providerTurns: 0, network: 0 }));
} finally { rmSync(root, { recursive: true, force: true }); }
