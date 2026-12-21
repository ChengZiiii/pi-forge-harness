import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const expected = '1.10.0';
const project = process.env.PI_FORGE_PROJECT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const localPackage = path.join(project, 'node_modules/@earendil-works/pi-coding-agent/package.json');

export function checkVersions(pi, env, coverageDir) {
  const local = JSON.parse(readFileSync(localPackage, 'utf8'));
  assert.equal(local.version, expected, `local SDK drift: ${localPackage}`);
  const quoted = `""${pi.replaceAll('"', '""')}" --version"`;
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', quoted], { env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 });
  assert.equal(result.status, 0, `Pi --version failed: ${result.stderr || result.error}`);
  assert.equal(result.stdout.trim(), expected, 'Pi RPC host version drift');
  mkdirSync(coverageDir);
  return { hostVersion: result.stdout.trim(), localSdkVersion: local.version, localSdkPackage: localPackage };
}

export function checkExecutedSdk(coverageDir, minCalls = 3) {
  const matches = [];
  for (const file of readdirSync(coverageDir).filter(f => f.endsWith('.json'))) {
    const coverage = JSON.parse(readFileSync(path.join(coverageDir, file), 'utf8'));
    for (const script of coverage.result) {
      if (!script.url.startsWith('file:')) continue;
      const fn = script.functions.find(f => f.functionName === 'createAgentSession' && f.ranges.some(r => r.count > 0));
      if (!fn) continue;
      const source = fileURLToPath(script.url);
      let dir = path.dirname(source);
      while (true) {
        try {
          const packagePath = path.join(dir, 'package.json');
          const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
          matches.push({ source, packagePath, name: pkg.name, version: pkg.version, calls: fn.ranges[0].count });
          break;
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        const parent = path.dirname(dir); if (parent === dir) break; dir = parent;
      }
    }
  }
  assert(matches.length, 'no executed createAgentSession found in V8 coverage');
  assert(matches.reduce((sum, match) => sum + match.calls, 0) >= minCalls, `expected at least ${minCalls} executed SDK session calls`);
  for (const match of matches) {
    assert.equal(match.name, '@earendil-works/pi-coding-agent', `unexpected executed SDK source: ${JSON.stringify(match)}`);
    assert.equal(match.version, expected, `executed SDK version drift: ${JSON.stringify(match)}`);
  }
  return matches;
}
