import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';

// 1.2: reusable isolated environment smoke. Establishes that a scripted empty
// session uses no credentials, no outbound network and does not touch the
// real ~/.pi configuration.
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const realAgent = path.join(os.homedir(), '.pi', 'agent');
const realSettings = path.join(realAgent, 'settings.json');
const hashFile = file => existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'absent';
const before = hashFile(realSettings);
const root = mkdtempSync(path.join(here, '.empty-session-'));
const fsState = createIsolatedEnv(root);
const work = path.join(fsState.dir, 'work');
const { mkdirSync } = await import('node:fs');
mkdirSync(work);
const providerLog = path.join(root, 'provider.jsonl');
const env = { ...fsState.env, OFFLINE_PROVIDER_LOG: providerLog, OFFLINE_SCENARIO: 'tool' };
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'provider.js'), '--extension', path.resolve(here, '../../src/index.ts')];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const records = [];
  let buffer = '', stderr = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`empty-session timeout: ${stderr}`)); }, 60000);
    child.on('error', reject);
    child.stderr.on('data', x => { stderr += x; });
    child.stdout.on('data', x => { buffer += x; let n; while ((n = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try { const event = JSON.parse(line); records.push(event); if (event.type === 'agent_settled') child.stdin.end(); } catch (error) { reject(error); } } });
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`empty-session exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Execute the scripted fixture.' }) + '\n');
  });
  assert(!records.some(r => r.type === 'extension_error'), `extension error: ${JSON.stringify(records.filter(r => r.type === 'extension_error'))}`);
  assert(!/failed to load extension|extension.*error/i.test(stderr), stderr);
  const messages = records.filter(r => r.type === 'message_end' && r.message?.role === 'assistant').map(r => r.message);
  assert(messages.length && messages.every(m => m.provider === 'offline-script' && m.usage.totalTokens === 0));
  const outbound = readJsonl(fsState.networkLog);
  assert.equal(outbound.length, 0, `unexpected network: ${JSON.stringify(outbound)}`);
  assert.equal(hashFile(realSettings), before, 'real ~/.pi/agent/settings.json changed');
  const result = { versions, provider: 'offline-script', messages: messages.length, tokens: 0, outbound: outbound.length, realSettingsUnchanged: true, networkGuard: 'node-socket-dns' };
  console.log(JSON.stringify(result));
} finally {
  rmSync(root, { recursive: true, force: true });
}
