// Deterministic, known-answer sample builder for the three-way native project
// search benchmark (tasks 1.1 / 3.1). Large sample trees live under the OS
// temp directory; manifests and summaries live under
// archive/2026-12-22-search/bench/samples/.
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../..');
export const BENCH_ARCHIVE = process.env.PI_FORGE_BENCH_ROOT || path.join(repoRoot, 'archive', '2026-12-22-search', 'bench');
export const SAMPLES_DIR = path.join(BENCH_ARCHIVE, 'samples');
export const RESULTS_DIR = path.join(BENCH_ARCHIVE, 'results');

export const SAMPLE_SCHEMA = 'pi-forge-native-project-bench/sample@1';
export const GENERATOR = 'native-project-bench/generator@1';
export const SEED = 20261222;
export const BYTES_PER_FILE = 1024;

export const NO_HIT_TOKEN = 'ZZZ_PI_FORGE_NPROJ_NO_HIT_TOKEN';
export const SPARSE_TOKEN = 'PI_FORGE_NPROJ_SPARSE_NEEDLE';
export const DENSE_TOKEN = 'PI_FORGE_NPROJ_DENSE_NEEDLE';
export const SUB427_TOKEN = 'PI_FORGE_SUB427_NEEDLE';
export const SUB8643_TOKEN = 'PI_FORGE_SUB8643_NEEDLE';
export const IMPORT_TOKEN = 'import';
export const SUB427_FILES_WITH_EXTRA = 312;
export const SUB427_MATCH_COUNT = 739;
export const SUB8643_MATCH_COUNT = 258;
export const TS_SNAPSHOT_FILE_COUNT = 179;
export const TS_SNAPSHOT_AGGREGATE = 'dc95e3b6bf3112754105e1e58210b95a8795c385ce12fa32ea42beb9da4c6756';

export const SYNTHETIC_SPECS = [
  { id: 'tree-500', kind: 'normal', count: 500, sparseEvery: 20, denseEvery: 10 },
  { id: 'tree-427', kind: 'sub427', count: 427 },
  { id: 'tree-8643', kind: 'sub8643', count: 8643 },
  { id: 'tree-10000', kind: 'normal', count: 10000, sparseEvery: 250, denseEvery: 10 },
  { id: 'tree-100000', kind: 'normal', count: 100000, sparseEvery: 2500, denseEvery: 10 },
];

export const SAMPLE_IDS = ['179-ts', ...SYNTHETIC_SPECS.map(spec => spec.id)];

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return file;
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function tempBase(env = process.env) {
  const override = env.PI_FORGE_NATIVE_BENCH_TEMP;
  if (override && override.trim()) return path.resolve(override);
  return path.join(os.tmpdir(), 'pi-forge-native-project-bench', '2026-12-22');
}

export function samplePaths(env = process.env) {
  const base = tempBase(env);
  return {
    base,
    fixtures: path.join(base, 'fixtures'),
    snapshot179: path.join(base, 'samples', '179-ts-snapshot'),
    runs: path.join(base, 'runs'),
    archiveRoot: BENCH_ARCHIVE,
    samplesDir: SAMPLES_DIR,
    resultsDir: RESULTS_DIR,
    archive179: path.join(SAMPLES_DIR, '179-ts-snapshot'),
    manifest179: path.join(SAMPLES_DIR, '179-ts.manifest.json'),
  };
}

export function syntheticRoot(id, env = process.env) {
  return path.join(samplePaths(env).fixtures, id);
}

export function manifestPathFor(id) {
  return path.join(SAMPLES_DIR, `${id}.manifest.json`);
}

export function relativeSamplePath(index) {
  return `tree/d${Math.floor(index / 100)}/file-${String(index).padStart(5, '0')}.txt`;
}

function padContent(head) {
  const headBytes = Buffer.byteLength(head, 'utf8');
  if (headBytes + 1 > BYTES_PER_FILE) throw new Error(`head too large: ${headBytes}`);
  const fill = BYTES_PER_FILE - headBytes - 1;
  const buffer = Buffer.from(head + 'x'.repeat(fill) + '\n', 'utf8');
  if (buffer.length !== BYTES_PER_FILE) throw new Error(`content must be ${BYTES_PER_FILE} bytes, got ${buffer.length}`);
  return buffer;
}

export function normalTreeContent(index, spec) {
  const markers = [];
  if (spec.sparseEvery && index % spec.sparseEvery === 0) markers.push(SPARSE_TOKEN);
  if (spec.denseEvery && index % spec.denseEvery === 0) markers.push(DENSE_TOKEN);
  const head = `index=${String(index).padStart(6, '0')}${markers.length ? ' ' + markers.join(' ') : ''}\n`;
  return padContent(head);
}

export function sub427Content(index) {
  const lines = [SUB427_TOKEN];
  if (index < SUB427_FILES_WITH_EXTRA) lines.push(SUB427_TOKEN);
  const head = lines.join('\n') + '\n';
  const headBytes = Buffer.byteLength(head, 'utf8');
  if (headBytes + 1 > BYTES_PER_FILE) throw new Error(`sub427 head too large: ${headBytes}`);
  const buffer = Buffer.from(head + 'x'.repeat(BYTES_PER_FILE - headBytes - 1) + '\n', 'utf8');
  if (buffer.length !== BYTES_PER_FILE) throw new Error(`sub427 content must be ${BYTES_PER_FILE} bytes`);
  return buffer;
}

export function sub8643Content(index) {
  const token = index < SUB8643_MATCH_COUNT ? ` ${SUB8643_TOKEN}` : '';
  const head = `index=${String(index).padStart(6, '0')}${token}\n`;
  return padContent(head);
}

export function contentFor(spec, index) {
  if (spec.kind === 'sub427') return sub427Content(index);
  if (spec.kind === 'sub8643') return sub8643Content(index);
  return normalTreeContent(index, spec);
}

export function sortEntries(entries) {
  return [...entries].sort((a, b) => {
    if (a.path < b.path) return -1;
    if (a.path > b.path) return 1;
    return a.line - b.line;
  });
}

/** Remove only the line terminator; leading/trailing content spaces are data. */
export function normalizeEntryText(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r?\n$/, '');
}

export function entryContentKey(entry) {
  return `${entry.path}:${entry.line}:${normalizeEntryText(entry.text)}`;
}

export function summarizeEntries(input) {
  const entries = sortEntries(input).map(entry => ({
    ...entry,
    text: normalizeEntryText(entry.text),
  }));
  const paths = [...new Set(entries.map(entry => entry.path))];
  return {
    count: entries.length,
    pathCount: paths.length,
    pathDigest: sha256(paths.join('\n')),
    entryDigest: sha256(entries.map(entry => `${entry.path}:${entry.line}`).join('\n')),
    entryContentDigest: sha256(entries.map(entryContentKey).join('\n')),
    firstFive: entries.slice(0, 5),
    lastThree: entries.slice(-3),
  };
}

function expectedKnown(spec, entriesByToken) {
  if (spec.kind === 'sub427') {
    const summary = summarizeEntries(entriesByToken[SUB427_TOKEN] || []);
    if (summary.count !== SUB427_MATCH_COUNT) {
      throw new Error(`sub427 expected ${SUB427_MATCH_COUNT} entries, got ${summary.count}`);
    }
    return { token: SUB427_TOKEN, matches: summary };
  }
  if (spec.kind === 'sub8643') {
    const summary = summarizeEntries(entriesByToken[SUB8643_TOKEN] || []);
    if (summary.count !== SUB8643_MATCH_COUNT) {
      throw new Error(`sub8643 expected ${SUB8643_MATCH_COUNT} entries, got ${summary.count}`);
    }
    return { token: SUB8643_TOKEN, matches: summary };
  }
  if ((entriesByToken[NO_HIT_TOKEN] || []).length !== 0) throw new Error('no-hit token unexpectedly present');
  return {
    noHitToken: NO_HIT_TOKEN,
    noHitMatches: 0,
    sparseToken: SPARSE_TOKEN,
    sparse: summarizeEntries(entriesByToken[SPARSE_TOKEN] || []),
    denseToken: DENSE_TOKEN,
    dense: summarizeEntries(entriesByToken[DENSE_TOKEN] || []),
  };
}

function scanTokenEntries(root, tokens) {
  const files = [];
  const entriesByToken = Object.fromEntries(tokens.map(token => [token, []]));
  let totalBytes = 0;
  let directoryCount = 0;
  const walk = dir => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) {
        directoryCount++;
        walk(abs);
      } else if (item.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join('/');
        files.push({ rel, abs });
      }
    }
  };
  walk(root);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const treeHash = createHash('sha256');
  const fileInfo = [];
  for (const file of files) {
    const bytes = readFileSync(file.abs);
    totalBytes += bytes.length;
    fileInfo.push({ path: file.rel, bytes: bytes.length, sha256: sha256(bytes) });
    treeHash.update(`${file.rel}\0${bytes.length}\0${sha256(bytes)}\n`);
    const lines = bytes.toString('utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const token of tokens) {
        if (line.includes(token)) entriesByToken[token].push({ path: file.rel, line: index + 1, text: line });
      }
    });
  }
  return {
    fileCount: files.length,
    directoryCount,
    totalBytes,
    treeDigest: treeHash.digest('hex'),
    files: fileInfo,
    entriesByToken,
  };
}

export function generateSyntheticSample(spec, { force = false, env = process.env } = {}) {
  const root = syntheticRoot(spec.id, env);
  const manifestPath = manifestPathFor(spec.id);
  if (!force && existsSync(manifestPath) && existsSync(root)) {
    try {
      const manifest = readJson(manifestPath);
      if (manifest.id === spec.id && manifest.generator === GENERATOR && manifest.fileCount === spec.count && manifest.root === root) {
        return manifest;
      }
    } catch { /* regenerate */ }
  }
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const entriesByToken = {
    [NO_HIT_TOKEN]: [], [SPARSE_TOKEN]: [], [DENSE_TOKEN]: [], [SUB427_TOKEN]: [], [SUB8643_TOKEN]: [],
  };
  const tokens = spec.kind === 'sub427'
    ? [SUB427_TOKEN]
    : spec.kind === 'sub8643'
      ? [SUB8643_TOKEN]
      : [NO_HIT_TOKEN, SPARSE_TOKEN, DENSE_TOKEN];
  const treeHash = createHash('sha256');
  const digestByRel = new Map();
  let totalBytes = 0;
  let directoryCount = 1; // the shared `tree` root directory
  let lastDir = -1;
  for (let i = 0; i < spec.count; i++) {
    const dirIndex = Math.floor(i / 100);
    if (dirIndex !== lastDir) {
      mkdirSync(path.join(root, 'tree', `d${dirIndex}`), { recursive: true });
      directoryCount++;
      lastDir = dirIndex;
    }
    const rel = relativeSamplePath(i);
    const content = contentFor(spec, i);
    writeFileSync(path.join(root, rel), content);
    totalBytes += content.length;
    digestByRel.set(rel, sha256(content));
    if (spec.kind === 'sub427') {
      entriesByToken[SUB427_TOKEN].push({ path: rel, line: 1, text: SUB427_TOKEN });
      if (i < SUB427_FILES_WITH_EXTRA) entriesByToken[SUB427_TOKEN].push({ path: rel, line: 2, text: SUB427_TOKEN });
    } else if (spec.kind === 'sub8643') {
      if (i < SUB8643_MATCH_COUNT) {
        const line1 = content.toString('utf8').split(/\r?\n/, 1)[0];
        entriesByToken[SUB8643_TOKEN].push({ path: rel, line: 1, text: line1 });
      }
    } else {
      const line1 = content.toString('utf8').split(/\r?\n/, 1)[0];
      if (line1.includes(NO_HIT_TOKEN)) entriesByToken[NO_HIT_TOKEN].push({ path: rel, line: 1, text: line1 });
      if (line1.includes(SPARSE_TOKEN)) entriesByToken[SPARSE_TOKEN].push({ path: rel, line: 1, text: line1 });
      if (line1.includes(DENSE_TOKEN)) entriesByToken[DENSE_TOKEN].push({ path: rel, line: 1, text: line1 });
    }
  }
  // Hash in the same lexicographic order the verifier walks the tree, so the
  // numeric creation order (d0,d1,...,d10) can never diverge from d0,d1,d10,...
  for (const rel of [...digestByRel.keys()].sort()) {
    const content = contentFor(spec, Number(rel.match(/file-(\d+)\.txt$/)[1]));
    treeHash.update(`${rel}\0${content.length}\0${digestByRel.get(rel)}\n`);
  }
  const manifest = {
    schema: SAMPLE_SCHEMA,
    id: spec.id,
    kind: spec.kind,
    generator: GENERATOR,
    seed: SEED,
    createdAt: new Date().toISOString(),
    root,
    archiveRoot: null,
    fileCount: spec.count,
    directoryCount,
    bytesPerFile: BYTES_PER_FILE,
    totalBaseBytes: totalBytes,
    treeDigest: treeHash.digest('hex'),
    layout: 'tree/d{floor(index/100)}/file-{index padded 5}.txt',
    spec,
    known: expectedKnown(spec, entriesByToken),
  };
  writeJson(manifestPath, manifest);
  return manifest;
}

export function verifySyntheticSample(manifest, { root = manifest.root } = {}) {
  const spec = manifest.spec;
  const tokens = spec.kind === 'sub427'
    ? [SUB427_TOKEN]
    : spec.kind === 'sub8643'
      ? [SUB8643_TOKEN]
      : [NO_HIT_TOKEN, SPARSE_TOKEN, DENSE_TOKEN];
  const scan = scanTokenEntries(root, tokens);
  const problems = [];
  if (scan.fileCount !== manifest.fileCount) problems.push(`fileCount:${scan.fileCount}!=${manifest.fileCount}`);
  if (scan.directoryCount !== manifest.directoryCount) problems.push(`directoryCount:${scan.directoryCount}!=${manifest.directoryCount}`);
  if (scan.totalBytes !== manifest.totalBaseBytes) problems.push(`bytes:${scan.totalBytes}!=${manifest.totalBaseBytes}`);
  if (scan.treeDigest !== manifest.treeDigest) problems.push('treeDigestMismatch');
  for (const file of scan.files) {
    if (file.bytes !== manifest.bytesPerFile) problems.push(`size:${file.path}:${file.bytes}`);
  }
  const actualKnown = expectedKnown(spec, scan.entriesByToken);
  const compare = (label, actual, expected) => {
    if (!expected) return;
    if (actual.count !== expected.count) problems.push(`${label}.count:${actual.count}!=${expected.count}`);
    if (actual.pathCount !== expected.pathCount) problems.push(`${label}.pathCount:${actual.pathCount}!=${expected.pathCount}`);
    if (actual.pathDigest !== expected.pathDigest) problems.push(`${label}.pathDigestMismatch`);
    if (actual.entryDigest !== expected.entryDigest) problems.push(`${label}.entryDigestMismatch`);
    if (actual.entryContentDigest !== expected.entryContentDigest) problems.push(`${label}.entryContentDigestMismatch`);
  };
  if (spec.kind === 'sub427' || spec.kind === 'sub8643') {
    compare('matches', actualKnown.matches, manifest.known.matches);
  } else {
    if (actualKnown.noHitToken !== manifest.known.noHitToken) problems.push('noHitTokenMismatch');
    if ((scan.entriesByToken[NO_HIT_TOKEN] || []).length !== 0) problems.push('noHitTokenPresent');
    compare('sparse', actualKnown.sparse, manifest.known.sparse);
    compare('dense', actualKnown.dense, manifest.known.dense);
  }
  return {
    ok: problems.length === 0,
    problems,
    fileCount: scan.fileCount,
    directoryCount: scan.directoryCount,
    bytes: scan.totalBytes,
    treeDigest: scan.treeDigest,
    actualKnown,
  };
}

export function ensureSyntheticSample(spec, { force = false, verify = true, env = process.env } = {}) {
  const manifest = generateSyntheticSample(spec, { force, env });
  if (!verify) return manifest;
  const verified = verifySyntheticSample(manifest);
  if (!verified.ok) throw new Error(`${spec.id} sample verification failed: ${verified.problems.slice(0, 10).join('; ')}`);
  return manifest;
}

// ---------------------------------------------------------------------------
// 179 TS snapshot (frozen copy of the prior 2026-12-21 shell-bench sample)
// ---------------------------------------------------------------------------
function pickExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function old179SourceManifest() {
  return pickExisting([
    process.env.PI_FORGE_179_MANIFEST,
    path.resolve(repoRoot, '../pi-forge/archive/2026-12-21-shell/bench/179-ts-snapshot.manifest.json'),
    path.join(SAMPLES_DIR, '179-ts-source.manifest.json'),
  ]);
}

function old179SourceRoot(snapshotName = '179-ts-snapshot') {
  return pickExisting([
    process.env.PI_FORGE_179_SOURCE,
    path.join(os.tmpdir(), 'pi-forge-shell-bench', '2026-12-21', '179-ts-snapshot'),
    path.resolve(repoRoot, '../pi-forge'),
  ]);
}

function verifyFilesAgainstManifest(files, root) {
  const problems = [];
  for (const entry of files) {
    const abs = path.join(root, entry.path);
    if (!existsSync(abs)) {
      problems.push(`missing:${entry.path}`);
      continue;
    }
    const bytes = readFileSync(abs);
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) problems.push(`modified:${entry.path}`);
  }
  return problems;
}

function scanImportGroundTruth(files, root, sourceRootNotUsed) {
  const entries = [];
  let noHit = 0;
  let filesWithImport = 0;
  let totalBytes = 0;
  for (const entry of files) {
    const bytes = readFileSync(path.join(root, entry.path));
    totalBytes += bytes.length;
    const lines = bytes.toString('utf8').split(/\r?\n/);
    let hasImport = false;
    lines.forEach((line, index) => {
      if (line.includes(NO_HIT_TOKEN)) noHit++;
      if (line.includes(IMPORT_TOKEN)) {
        entries.push({ path: entry.path, line: index + 1, text: line });
        hasImport = true;
      }
    });
    if (hasImport) filesWithImport++;
  }
  const summary = summarizeEntries(entries);
  return {
    totalBytes,
    noHit,
    filesWithImport,
    import: summary,
  };
}

export function verify179Snapshot(manifest, { root = manifest.archiveRoot } = {}) {
  const problems = [];
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length !== TS_SNAPSHOT_FILE_COUNT) {
    problems.push(`manifestFileCount:${manifest?.files?.length}`);
    return { ok: false, problems, root };
  }
  if (manifest.aggregateSha256 !== TS_SNAPSHOT_AGGREGATE) problems.push('aggregateSha256Mismatch');
  if (!existsSync(root)) problems.push('rootMissing');
  else {
    problems.push(...verifyFilesAgainstManifest(manifest.files, root));
    const actualFiles = [];
    const walk = dir => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, item.name);
        if (item.isDirectory()) walk(abs);
        else if (item.isFile()) actualFiles.push(path.relative(root, abs).split(path.sep).join('/'));
      }
    };
    walk(root);
    const expected = new Set(manifest.files.map(entry => entry.path));
    const extra = actualFiles.filter(file => !expected.has(file));
    const missing = manifest.files.map(entry => entry.path).filter(file => !actualFiles.includes(file));
    if (extra.length) problems.push(`extra:${extra.slice(0, 5).join(',')}`);
    if (missing.length) problems.push(`missing:${missing.slice(0, 5).join(',')}`);
    if (manifest.known?.import?.entryDigest) {
      const truth = scanImportGroundTruth(manifest.files, root);
      if (truth.noHit !== 0) problems.push(`noHitTokenFound:${truth.noHit}`);
      if (truth.import.entryDigest !== manifest.known.import.entryDigest) problems.push('importEntryDigestMismatch');
      if (truth.import.entryContentDigest !== manifest.known.import.entryContentDigest) problems.push('importEntryContentDigestMismatch');
      if (truth.import.count !== manifest.known.import.count) problems.push(`importCount:${truth.import.count}!=${manifest.known.import.count}`);
      if (truth.filesWithImport !== manifest.known.importFileCount) problems.push(`importFileCount:${truth.filesWithImport}!=${manifest.known.importFileCount}`);
    }
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)], root };
}

export function freeze179Snapshot({ force = false } = {}) {
  const paths = samplePaths();
  if (!force && existsSync(paths.manifest179) && existsSync(paths.archive179)) {
    try {
      const manifest = readJson(paths.manifest179);
      const verified = verify179Snapshot(manifest);
      if (verified.ok) return manifest;
    } catch { /* refreeze */ }
  }
  const sourceManifestPath = old179SourceManifest();
  if (!sourceManifestPath) throw new Error('179 TS source manifest not found');
  const oldManifest = readJson(sourceManifestPath);
  if (!Array.isArray(oldManifest.files) || oldManifest.files.length !== TS_SNAPSHOT_FILE_COUNT) {
    throw new Error(`179 TS source manifest must list ${TS_SNAPSHOT_FILE_COUNT} files`);
  }
  const aggregate = sha256(JSON.stringify(oldManifest.files));
  if (aggregate !== TS_SNAPSHOT_AGGREGATE) throw new Error(`179 TS source manifest aggregate mismatch: ${aggregate}`);
  const candidates = [
    process.env.PI_FORGE_179_SOURCE,
    path.join(os.tmpdir(), 'pi-forge-shell-bench', '2026-12-21', '179-ts-snapshot'),
    path.resolve(repoRoot, '../pi-forge'),
  ].filter(Boolean);
  let sourceRoot = null;
  let sourceProblems = [];
  for (const candidate of candidates) {
    const problems = verifyFilesAgainstManifest(oldManifest.files, candidate);
    if (problems.length === 0) {
      sourceRoot = candidate;
      break;
    }
    sourceProblems = problems;
  }
  if (!sourceRoot) throw new Error(`179 TS source files unavailable: ${sourceProblems.slice(0, 5).join('; ')}`);
  rmSync(paths.archive179, { recursive: true, force: true });
  ensureDir(paths.archive179);
  for (const entry of oldManifest.files) {
    const dest = path.join(paths.archive179, entry.path);
    ensureDir(path.dirname(dest));
    copyFileSync(path.join(sourceRoot, entry.path), dest);
  }
  const truth = scanImportGroundTruth(oldManifest.files, paths.archive179);
  if (truth.noHit !== 0) throw new Error(`179 TS no-hit token present: ${truth.noHit}`);
  const manifest = {
    schema: SAMPLE_SCHEMA,
    id: '179-ts',
    kind: '179-ts',
    generator: 'frozen-snapshot-from-prior-shell-bench@1',
    seed: SEED,
    createdAt: new Date().toISOString(),
    sourceRepo: oldManifest.sourceRepo || null,
    gitHead: oldManifest.gitHead || null,
    sourceManifest: sourceManifestPath,
    sourceManifestFiles: oldManifest.files,
    files: oldManifest.files,
    fileCount: oldManifest.files.length,
    totalBaseBytes: truth.totalBytes,
    bytesPerFile: null,
    aggregateSha256: aggregate,
    archiveRoot: paths.archive179,
    root: paths.snapshot179,
    known: {
      noHitToken: NO_HIT_TOKEN,
      noHitMatches: 0,
      importToken: IMPORT_TOKEN,
      import: truth.import,
      importFileCount: truth.filesWithImport,
      findTs: {
        count: oldManifest.files.length,
        pathDigest: sha256(oldManifest.files.map(entry => entry.path).join('\n')),
      },
    },
  };
  writeJson(paths.manifest179, manifest);
  const verified = verify179Snapshot(manifest);
  if (!verified.ok) throw new Error(`179 TS frozen snapshot verification failed: ${verified.problems.slice(0, 10).join('; ')}`);
  return manifest;
}

export function materialize179Snapshot({ force = false } = {}) {
  const paths = samplePaths();
  const manifestPath = paths.manifest179;
  if (!existsSync(manifestPath)) throw new Error('179 TS manifest missing; run samples stage first');
  const manifest = readJson(manifestPath);
  const verifiedArchive = verify179Snapshot(manifest);
  if (!verifiedArchive.ok) throw new Error(`179 TS archive verification failed: ${verifiedArchive.problems.slice(0, 5).join('; ')}`);
  if (!force && existsSync(paths.snapshot179)) {
    const problems = verifyFilesAgainstManifest(manifest.files, paths.snapshot179);
    if (problems.length === 0) return { manifest, root: paths.snapshot179 };
  }
  rmSync(paths.snapshot179, { recursive: true, force: true });
  ensureDir(paths.snapshot179);
  for (const entry of manifest.files) {
    const dest = path.join(paths.snapshot179, entry.path);
    ensureDir(path.dirname(dest));
    copyFileSync(path.join(paths.archive179, entry.path), dest);
  }
  const problems = verifyFilesAgainstManifest(manifest.files, paths.snapshot179);
  if (problems.length) throw new Error(`179 TS materialization failed: ${problems.slice(0, 5).join('; ')}`);
  return { manifest, root: paths.snapshot179 };
}

export function loadSample(id, { env = process.env } = {}) {
  const manifestPath = manifestPathFor(id);
  if (!existsSync(manifestPath)) throw new Error(`sample manifest missing for ${id}: ${manifestPath}`);
  const manifest = readJson(manifestPath);
  if (id === '179-ts') {
    const materialized = materialize179Snapshot();
    return { id, ...materialized, manifestPath, kind: '179-ts', root: materialized.root };
  }
  const spec = SYNTHETIC_SPECS.find(item => item.id === id);
  if (!spec) throw new Error(`unknown sample id: ${id}`);
  let root = syntheticRoot(id, env);
  if (!existsSync(root)) {
    generateSyntheticSample(spec, { force: true, env });
    root = syntheticRoot(id, env);
  }
  return { id, manifest, manifestPath, kind: manifest.kind, root };
}

export function ensureAllSamples({ force = false, only = null, verify = true, env = process.env } = {}) {
  const wanted = only && only.length ? only : SAMPLE_IDS;
  for (const id of wanted) {
    if (!SAMPLE_IDS.includes(id)) throw new Error(`unknown sample: ${id}`);
  }
  const index = {
    schema: 'pi-forge-native-project-bench/sample-index@1',
    generator: GENERATOR,
    seed: SEED,
    createdAt: new Date().toISOString(),
    samples: {},
  };
  for (const id of wanted) {
    if (id === '179-ts') {
      const manifest = freeze179Snapshot({ force });
      const materialized = materialize179Snapshot({ force });
      const verified = verify179Snapshot(manifest);
      if (!verified.ok) throw new Error(`179-ts verification failed: ${verified.problems.slice(0, 10).join('; ')}`);
      index.samples[id] = {
        id,
        kind: manifest.kind,
        root: materialized.root,
        archiveRoot: manifest.archiveRoot,
        manifestPath: samplePaths(env).manifest179,
        fileCount: manifest.fileCount,
        totalBaseBytes: manifest.totalBaseBytes,
        aggregateSha256: manifest.aggregateSha256,
        known: {
          noHitMatches: manifest.known.noHitMatches,
          importCount: manifest.known.import.count,
          importPathCount: manifest.known.import.pathCount,
          importDigest: manifest.known.import.entryDigest,
          importFileCount: manifest.known.importFileCount,
          findTsCount: manifest.known.findTs.count,
        },
        verified,
      };
    } else {
      const spec = SYNTHETIC_SPECS.find(item => item.id === id);
      const manifest = ensureSyntheticSample(spec, { force, verify, env });
      const verified = verifySyntheticSample(manifest);
      if (!verified.ok) throw new Error(`${id} verification failed: ${verified.problems.slice(0, 10).join('; ')}`);
      index.samples[id] = {
        id,
        kind: manifest.kind,
        root: manifest.root,
        archiveRoot: null,
        manifestPath: manifestPathFor(id),
        fileCount: manifest.fileCount,
        directoryCount: manifest.directoryCount,
        totalBaseBytes: manifest.totalBaseBytes,
        treeDigest: manifest.treeDigest,
        known: manifest.known,
        verified: {
          ok: verified.ok,
          problems: verified.problems,
          fileCount: verified.fileCount,
          bytes: verified.bytes,
          treeDigest: verified.treeDigest,
        },
      };
    }
  }
  if (!only) writeJson(path.join(SAMPLES_DIR, 'index.json'), index);
  return index;
}

export function readSampleIndex() {
  const file = path.join(SAMPLES_DIR, 'index.json');
  if (!existsSync(file)) return null;
  try { return readJson(file); } catch { return null; }
}

export function writeJsonFile(file, value) {
  return writeJson(file, value);
}

export function readJsonFile(file) {
  return readJson(file);
}

export function existsFile(file) {
  return existsSync(file);
}

export function fileStat(file) {
  return existsSync(file) ? statSync(file) : null;
}

export function listFilesRecursive(root) {
  const out = [];
  const walk = dir => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) walk(abs);
      else if (item.isFile()) out.push(abs);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

export function isUnder(root, candidate) {
  const norm = value => path.resolve(String(value)).replaceAll('\\', '/').toLowerCase();
  const r = norm(root);
  const c = norm(candidate);
  return c === r || c.startsWith(r.replace(/\/$/, '') + '/');
}

export function lstatIsLink(file) {
  try { return lstatSync(file).isSymbolicLink(); } catch { return false; }
}

export function posixRelative(from, to) {
  return path.relative(from, to).split(path.sep).join('/');
}
