'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-adapter-'));
try {
  const install = path.join(process.env.LOCALAPPDATA, 'Programs', 'Paseo');
  const exe = path.join(install, 'Paseo.exe');
  const base = path.join(install, 'resources', 'app.asar', 'node_modules', '@getpaseo', 'server', 'dist', 'server', 'server', 'agent', 'providers', 'pi');
  const log = path.join(root, 'guard.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PASEO_HOME: path.join(root, 'paseo'), PI_CODING_AGENT_DIR: path.join(root, 'pi'), PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_OFFLINE: '1', ELECTRON_RUN_AS_NODE: '1', PASEO_TEST_PORTS: '1', PASEO_TEST_GUARD_LOG: log, NODE_OPTIONS: `--require="${path.join(__dirname, 'guard.cjs').replaceAll('\\', '/')}"` };
  const result = spawnSync(exe, [path.join(__dirname, 'adapter-load.cjs'), base, ...process.argv.slice(2)], { cwd: root, env, encoding: 'utf8', timeout: 20000, windowsHide: true });
  process.stdout.write(result.stdout); process.stderr.write(result.stderr);
  assert.equal(result.status, 0, `Electron adapter loader exited ${result.status} signal ${result.signal}`);
  const records = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert(records.some(x => x.kind === 'loaded'));
  assert(!records.some(x => x.kind !== 'loaded'), 'adapter load attempted guarded operation');
  console.log(JSON.stringify({ guard: 'loaded', guardedOperations: records.length - 1, daemon: 'not started' }));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
