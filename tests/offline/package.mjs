import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, '../..');
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(os.tmpdir(), 'pi-forge-package-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work'), packed = path.join(root, 'packed');
for (const dir of [agent, work, packed]) mkdirSync(dir);
const network = path.join(root, 'network.jsonl'), provider = path.join(root, 'provider.jsonl');
writeFileSync(path.join(agent, 'auth.json'), '{}');
writeFileSync(path.join(agent, 'settings.json'), '{}');
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
  npm_config_update_notifier: 'false', NO_UPDATE_NOTIFIER: '1', OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider, OFFLINE_SCENARIO: 'tool', NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const quote = s => `"${s.replaceAll('"', '""')}"`;
function command(executable, args, cwd = work) {
  const line = [executable, ...args].map(quote).join(' ');
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 60000 });
  assert.equal(result.status, 0, `${line}: ${result.stdout}\n${result.stderr}\n${result.error || ''}`);
  return result.stdout;
}
async function inspect(label, installed, extensionPath, packageRoot = path.join(packed, 'package')) {
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'provider.js')];
  const line = [pi, ...args].map(quote).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: work, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; const records = [];
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`${label} timeout: ${stderr}`)); }, 40000);
    child.on('error', reject); child.stderr.on('data', x => { stderr += x; });
    child.stdout.on('data', chunk => { stdout += chunk; let n; while ((n = stdout.indexOf('\n')) >= 0) { const line = stdout.slice(0, n).trim(); stdout = stdout.slice(n + 1); if (!line) continue; try { const event = JSON.parse(line); records.push(event); if (event.type === 'agent_settled') child.stdin.end(); } catch (e) { reject(new Error(`${label}: ${line}: ${e}`)); } } });
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${label} exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Run the scripted fixture.' }) + '\n');
  });
  assert(!records.some(r => r.type === 'extension_error'), `${label}: ${JSON.stringify(records)}`);
  assert(!/failed to load extension|extension path does not exist|extension.*error|extensions? failed|host-provided extension packages/i.test(stderr), stderr);
  const commands = records.find(r => r.id === 'commands' && r.success)?.data?.commands; assert(commands, JSON.stringify(records));
  for (const name of ['agents', 'hooks']) {
    const matches = commands.filter(c => c.name === name && c.source === 'extension');
    assert.equal(matches.length, installed ? 1 : 0, `${label}: ${name}: ${JSON.stringify(matches)}`);
    if (installed) assert.equal(path.resolve(matches[0].sourceInfo?.path || '').toLowerCase(), extensionPath.toLowerCase());
  }
  const skills = commands.filter(c => c.name === 'skill:computer-use' && c.source === 'skill');
  assert.equal(skills.length, installed ? 1 : 0, `${label}: ${JSON.stringify(skills)}`);
  if (installed) assert.equal(path.resolve(skills[0].sourceInfo?.path || '').toLowerCase(), path.join(packageRoot, 'skills', 'computer-use', 'SKILL.md').toLowerCase());
  const messages = records.filter(r => r.type === 'message_end' && r.message?.role === 'assistant').map(r => r.message);
  assert(messages.length && messages.every(m => m.provider === 'offline-script' && m.usage.totalTokens === 0));
  assert(records.some(r => r.type === 'tool_execution_end' && r.toolName === 'offline_probe' && !r.isError));
  return { label, commands: commands.filter(c => ['agents', 'hooks', 'skill:computer-use'].includes(c.name)), messages: messages.length, tokens: 0 };
}
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const npm = path.join(path.dirname(process.execPath), 'npm.cmd');
  const pack = JSON.parse(command(npm, ['pack', '--offline', '--json', '--ignore-scripts', '--no-audit', '--fund=false', '--pack-destination', packed, project]));
  assert.equal(pack.length, 1); const archive = path.join(packed, pack[0].filename);
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  assert(pack[0].files.some(f => f.path === 'node_modules/croner/package.json'), 'croner missing from archive');
  command(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xzf', archive, '-C', packed]);
  const source = path.join(packed, 'package'), manifest = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.pi.extensions, ['./dist/index.js']); assert.deepEqual(manifest.pi.skills, ['./skills']);
  const extension = path.join(source, 'dist', 'index.js'); readFileSync(extension); readFileSync(path.join(source, 'skills', 'computer-use', 'SKILL.md'));
  assert.equal(manifest.peerDependencies['@sinclair/typebox'], '*');
  assert(existsSync(path.join(source, 'node_modules', 'croner', 'package.json')));
  command(pi, ['install', source]);
  const results = [await inspect('installed', true, extension), await inspect('restarted', true, extension)];
  command(pi, ['remove', source]);
  results.push(await inspect('removed-restarted', false, extension));
  // Exercise restoration from a retained local release, not a registry alias.
  if (process.env.PI_FORGE_ROLLBACK_TGZ) {
    const prior = path.resolve(process.env.PI_FORGE_ROLLBACK_TGZ);
    const priorHash = createHash('sha256').update(readFileSync(prior)).digest('hex');
    assert.equal(priorHash, process.env.PI_FORGE_ROLLBACK_SHA256, 'unexpected rollback archive');
    const rollback = path.join(root, 'rollback');
    mkdirSync(rollback);
    command(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xzf', prior, '-C', rollback]);
    const previous = path.join(rollback, 'package');
    const oldManifest = JSON.parse(readFileSync(path.join(previous, 'package.json'), 'utf8'));
    assert.equal(oldManifest.name, manifest.name);
    assert.equal(oldManifest.version, process.env.PI_FORGE_ROLLBACK_VERSION);
    const oldEntry = path.join(previous, 'dist', 'index.js');
    command(pi, ['install', previous]);
    results.push(await inspect('rollback-' + oldManifest.version, true, oldEntry, previous));
    command(pi, ['remove', previous]);
    results.push(await inspect('rollback-removed', false, oldEntry, previous));
    assert.deepEqual(JSON.parse(readFileSync(path.join(agent, 'settings.json'), 'utf8')).packages ?? [], []);
  }
  const settings = JSON.parse(readFileSync(path.join(agent, 'settings.json'), 'utf8'));
  assert(!JSON.stringify(settings).includes(source.replaceAll('\\', '\\\\')), 'source remains in settings');
  let outgoing = ''; try { outgoing = readFileSync(network, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  assert.equal(outgoing.trim(), '', `network attempts: ${outgoing}`);
  const artifacts = path.join(project, 'artifacts'); mkdirSync(artifacts, { recursive: true });
  const candidate = path.join(artifacts, `${manifest.name}-${manifest.version}-${sha256}.tgz`);
  if (existsSync(candidate)) assert.equal(createHash('sha256').update(readFileSync(candidate)).digest('hex'), sha256);
  else copyFileSync(archive, candidate);
  assert.equal(createHash('sha256').update(readFileSync(candidate)).digest('hex'), sha256);
  console.log(JSON.stringify({ versions, candidate: { path: candidate, name: pack[0].name, version: pack[0].version, sha256, integrity: pack[0].integrity, bundled: pack[0].bundled }, results, blockedOutboundAttempts: 0, realInference: 0 }));
} finally { rmSync(root, { recursive: true, force: true }); }
