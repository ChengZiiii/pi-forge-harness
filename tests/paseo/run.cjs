'use strict';
// Windows-only, fail-closed preliminary gate. Never targets a user's daemon.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert/strict');
const here = __dirname;
const installation = process.env.LOCALAPPDATA;
if (process.platform !== 'win32' || !installation) throw Error('Windows Paseo installation required');
const exe = path.join(installation, 'Programs', 'Paseo', 'Paseo.exe');
const resources = path.join(installation, 'Programs', 'Paseo', 'resources');
const runner = path.join(resources, 'app.asar.unpacked', 'dist', 'daemon', 'node-entrypoint-runner.js');
const cli = path.join(resources, 'app.asar', 'node_modules', '@getpaseo', 'cli', 'dist', 'index.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-acceptance-'));
const reserve = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
(async () => {
  const port = await reserve(); const log = path.join(root, 'guard.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PASEO_HOME: path.join(root, 'paseo'), PI_CODING_AGENT_DIR: path.join(root, 'pi'), PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'),
    PI_OFFLINE: '1', PASEO_LISTEN: `127.0.0.1:${port}`, PASEO_RELAY_ENABLED: 'false',
    PASEO_TEST_PORTS: String(port), PASEO_TEST_GUARD_LOG: log,
    NODE_OPTIONS: `--require="${path.join(here, 'guard.cjs').replaceAll('\\', '/')}"` };
  const test = spawnSync(process.execPath, [path.join(here, 'guard-test.cjs')], { env, cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.equal(test.status, 0, `guard test failed: ${test.stdout}\n${test.stderr}`);
  console.log(test.stdout.trim());
  // NODE_OPTIONS instrumentation cannot constrain native binaries or Electron native networking.
  // No subprocesses are whitelisted until their full executable tree can be confined.
  const electronEnv = { ...env, ELECTRON_RUN_AS_NODE: '1', PASEO_NODE_ENV: 'production' };
  const version = spawnSync(exe, ['--disable-warning=DEP0040', runner, 'node-script', cli, '--version'], { env: electronEnv, cwd: root, encoding: 'utf8', timeout: 15000 });
  assert.equal(version.status, 0, `guarded CLI failed: ${version.stderr}`);
  assert.equal(version.stdout.trim(), '0.21.3');
  console.log('guarded Paseo CLI version: 0.21.3');
  const entries = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert(entries.some(e => e.kind === 'loaded' && e.pid !== process.pid));
  console.log(JSON.stringify({ guardTest: 'passed', cliVersion: version.stdout.trim(), port, deniedTestOperations: entries.filter(e => e.kind.startsWith('deny-')).length, daemon: 'not started', reason: 'Node preload is not an OS network sandbox; native code and child executables cannot be proved confined. No child executable has been whitelisted.' }));
})().catch(e => { console.error(e.stack); process.exitCode = 1; }).finally(() => fs.rmSync(root, { recursive: true, force: true }));
