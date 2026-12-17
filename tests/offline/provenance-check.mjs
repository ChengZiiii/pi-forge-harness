import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../..');
export const baselinePath = path.join(repoRoot, 'openspec/changes/harden-pi-forge-runtime-safety/provenance-baseline.json');

export function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function listSourceFiles(root = repoRoot) {
  const out = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  }
  walk(path.join(root, 'src'));
  return out.sort((a, b) => a.localeCompare(b));
}

export function computeSourceHashes(root = repoRoot) {
  const result = {};
  for (const file of listSourceFiles(root)) result[path.relative(root, file).split(path.sep).join('/')] = hashFile(file);
  return result;
}

export function compareToBaseline(baseline) {
  const current = computeSourceHashes();
  const changed = [];
  const added = [];
  const removed = [];
  for (const [file, hash] of Object.entries(current)) {
    if (!(file in baseline)) added.push({ file, newHash: hash });
    else if (baseline[file] !== hash) changed.push({ file, oldHash: baseline[file], newHash: hash });
  }
  for (const file of Object.keys(baseline)) if (!(file in current)) removed.push(file);
  return { current, changed, added, removed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] || '--report';
  const hashes = computeSourceHashes();
  if (mode === '--write-baseline') {
    writeFileSync(baselinePath, JSON.stringify({ date: new Date().toISOString(), count: Object.keys(hashes).length, files: hashes }, null, 2) + '\n');
    console.log(JSON.stringify({ written: baselinePath, count: Object.keys(hashes).length }));
  } else {
    if (!existsSync(baselinePath)) throw new Error(`baseline missing: ${baselinePath}`);
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')).files;
    const diff = compareToBaseline(baseline);
    console.log(JSON.stringify({ baselineCount: Object.keys(baseline).length, currentCount: Object.keys(diff.current).length, changed: diff.changed, added: diff.added, removed: diff.removed }, null, 2));
  }
}
