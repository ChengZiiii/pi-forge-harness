// Reuse the real Dynamic RPC/TUI scenario drivers; their command adapter must
// call asTypedDraft() before preparing a draft in the typed variant.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function asTypedDraft(input) {
  const p = JSON.parse(input.program);
  const step = s => {
    if (s.op === 'stage') return `stage(${[s.id,s.mode,s.group,s.args].map(v=>JSON.stringify(v)).join(',')})`;
    if (s.op === 'ask' || s.op === 'check') return `${s.op}(${JSON.stringify(s.id)},${JSON.stringify(s.ref)})`;
    if (s.op === 'parallel') return `parallel(${JSON.stringify(s.id)},{${Object.entries(s.branches).map(([k,v])=>`${JSON.stringify(k)}:[${v.map(step).join(',')}]`).join(',')}})`;
    throw new Error(`unsupported typed fixture step ${s.op}`);
  };
  return { ...input, format: 'typescript', program: `export default workflow(${JSON.stringify(p.limits)},[${p.body.map(step).join(',')}],${JSON.stringify(p.final)});` };
}

// Install artifact only; the caller supplies the unpacked npm package directory.
export async function verifyTypedDistribution(packageRoot) {
  const file = resolve(packageRoot, 'dist/forge/workflows/dynamic/typed-adapter.js');
  const require = createRequire(file);
  assert(existsSync(file));
  const pkg = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8'));
  assert(pkg.dependencies['@babel/parser']);
  assert(existsSync(resolve(packageRoot, 'dist/forge/workflows/dynamic/typed-authoring.d.ts')));
  const { prepareAuthoringEnvelope } = await import(pathToFileURL(file).href);
  const raw = JSON.stringify({ program: '{}', bindings: '{}' });
  assert.equal((await prepareAuthoringEnvelope(raw)).raw, raw);
  assert(!Object.keys(require.cache).some(f => f.includes('@babel/parser') || f.includes('@babel\\parser')), 'ordinary JSON loaded parser');
  const b = { roles: ['reader'], modules: {}, inputs: {}, groups: { scan: { mode: 'solo', inputs: {}, result: 'job', tasks: { job: { role: 'reader', description: 'scan', acceptance: ['done'], dependencies: [], resources: [], attempts: 1, output: 'bool' } } } }, questions: {}, artifacts: { audit: 'audit.txt' }, checks: { suite: { entry: 'check.mjs', args: [], cwd: '.', timeout: 1, artifacts: ['audit'] } } };
  const p = { v: 1, limits: { steps: 8, parallel: 1, attempts: 4, seconds: 60 }, body: [{ id: 'scanOnce', op: 'stage', mode: 'solo', group: 'scan', args: {} }], final: ['suite'] };
  const input = { objectId: 'typed', targetId: 'sample', objective: 'scan', source: { kind: 'session' }, bindings: JSON.stringify(b), program: JSON.stringify(p) };
  const result = await prepareAuthoringEnvelope(JSON.stringify(asTypedDraft(input)));
  assert.deepEqual(JSON.parse(JSON.parse(result.raw).program), p);
  assert.equal(result.draft.format, 'typescript');
  return { parsed: true, sourceDigest: result.draft.digest, package: pkg.version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert(process.argv[2], 'provide an isolated packaged installation directory');
  console.log(JSON.stringify(await verifyTypedDistribution(resolve(process.argv[2]))));
}
