// Three-way benchmark driver for accelerate-native-project-search (tasks 1.1 / 3.1).
//
// Stages:
//   node tests/offline/native-project-bench.mjs samples [--force] [--samples id,id]
//   node tests/offline/native-project-bench.mjs baseline
//   node tests/offline/native-project-bench.mjs smoke [--samples tree-500,tree-10000,tree-100000] [--runs 1] [--warmup 1]
//   node tests/offline/native-project-bench.mjs bench [--samples ...] [--runs 10] [--warmup 1] [--gate]
//   node tests/offline/native-project-bench.mjs selftest
//
// The smoke/bench stages accept --samples so 179 TS, 427/8643 substitutes and
// 500/10000/100000 trees can be rerun independently. All real Pi runs use the
// isolated loopback scripted provider (zero real model tokens); direct rg is
// measured as a separate startup-to-exit process.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BENCH_ARCHIVE, DENSE_TOKEN, GENERATOR, IMPORT_TOKEN,
  NO_HIT_TOKEN, RESULTS_DIR, SAMPLE_IDS, SAMPLES_DIR, SEED, SPARSE_TOKEN, SUB427_TOKEN, SUB8643_TOKEN,
  TS_SNAPSHOT_FILE_COUNT, ensureAllSamples, existsFile, isUnder, loadSample, manifestPathFor,
  normalizeEntryText, readJsonFile, readSampleIndex, repoRoot, samplePaths, sha256 as fixtureSha256,
  sortEntries, summarizeEntries, syntheticRoot, verify179Snapshot, verifySyntheticSample, writeJsonFile,
} from './native-project-bench-fixtures.mjs';
import {
  MAX_FILE_BYTES, MAX_SEARCH_OUTPUT_BYTES, PiBenchSession, aggregateProbe, buildDirectRgArgs, compactProbe,
  compactResult, compactRun, installed050Extension, median, nearestRankPercentile, nativeBaselineProbe, observedNativeArgs, newDistExtension,
  resolveRgPath, rgVersion, runDirectRg, sha256, summarizeDurations, defaultPi,
} from './native-project-bench-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_LIMIT = 100;
const TARGET_RG_500_DELTA_MS = 150;
const TARGET_10K_HARD_MS = 10_000;
const TARGET_10K_2X = 2;
const TARGET_100K_MS = 30_000;
const TARGET_DENSE_MS = 2_000;
const TARGET_DENSE_READS = 100;
const TARGET_FIND_ENUM = 100;

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options[key] = next;
        i++;
      } else {
        options[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  options.stage = positional[0] || 'selftest';
  return options;
}

function asInt(value, fallback) {
  if (value === undefined || value === true) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback;
}

function asBool(value) {
  return value === true || value === '1' || value === 'true' || value === 'yes';
}

function csv(value) {
  if (!value || value === true) return null;
  return String(value).split(',').map(item => item.trim()).filter(Boolean);
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return file;
}

function safeReadJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function commandVersion(command, args = ['--version']) {
  try {
    const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const firstLine = (result.stdout || result.stderr || '').split(/\r?\n/).find(Boolean) || '';
    return { command, status: result.status, version: firstLine.trim() };
  } catch (error) {
    return { command, error: error.message };
  }
}

/** Measure pi.cmd through cmd.exe itself (the documented wrapper path), then
 * keep the node launcher as a cross-check. Record every attempt. */
function piVersionInfo(piCommand) {
  const attempts = [];
  const firstLine = result => ((result.stdout || result.stderr || '').split(/\r?\n/).find(Boolean) || '').trim();
  const launcher = piCommand.replace(/\.cmd$/i, '-launcher.js');
  let cmdAttempt = null;
  if (process.platform === 'win32') {
    try {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const normalized = path.win32.normalize(String(piCommand));
      const result = spawnSync(comspec, ['/d', '/c', normalized, '--version'], {
        encoding: 'utf8', windowsHide: true, timeout: 15000,
      });
      cmdAttempt = { via: 'cmd /d /c', command: comspec, args: ['/d', '/c', normalized, '--version'], status: result.status, version: firstLine(result) };
      if (result.stderr && result.stderr.trim()) cmdAttempt.stderr = result.stderr.trim().slice(0, 300);
      attempts.push(cmdAttempt);
    } catch (error) {
      attempts.push({ via: 'cmd /d /c', error: error.message });
    }
  }
  if (existsSync(launcher)) {
    const viaNode = commandVersion(process.execPath, [launcher, '--version']);
    attempts.push({ via: `node ${path.basename(launcher)}`, ...viaNode });
  }
  const chosen = (cmdAttempt && cmdAttempt.status === 0 && cmdAttempt.version)
    ? cmdAttempt
    : attempts.find(item => item.status === 0 && item.version) || null;
  return {
    command: piCommand,
    launcher: existsSync(launcher) ? launcher : null,
    status: chosen?.status ?? null,
    version: chosen?.version ?? '',
    attempts,
  };
}

function diskInfo() {
  if (process.platform !== 'win32') return null;
  const script = "$ErrorActionPreference='Stop';" +
    "$p=Get-Partition -DriveLetter C | Select-Object -First 1;" +
    "$d=Get-PhysicalDisk -DeviceNumber $p.DiskNumber | Select-Object -First 1;" +
    "[pscustomobject]@{drive='C';diskNumber=[int]$p.DiskNumber;friendlyName=[string]$d.FriendlyName;mediaType=[string]$d.MediaType;busType=[string]$d.BusType;size=[int64]$d.Size} | ConvertTo-Json -Compress";
  try {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 20000,
    });
    if (result.status !== 0) return { error: firstLineText(result) || `powershell exit ${result.status}` };
    const parsed = JSON.parse(String(result.stdout || '').trim());
    return parsed;
  } catch (error) {
    return { error: error.message };
  }
}

function firstLineText(result) {
  return ((result?.stdout || result?.stderr || '').split(/\r?\n/).find(Boolean) || '').trim();
}

function wherePath(name) {
  try {
    const result = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (result.status !== 0) return null;
    return result.stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) || null;
  } catch {
    return null;
  }
}

function gitRead(args) {
  try {
    const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (result.status !== 0) return null;
    return (result.stdout || '').trim() || null;
  } catch {
    return null;
  }
}

function listFilesRelative(root) {
  const files = [];
  const walk = dir => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, item.name);
      if (item.isDirectory()) walk(abs);
      else if (item.isFile()) files.push(path.relative(root, abs).split(path.sep).join('/'));
    }
  };
  if (existsSync(root)) walk(root);
  files.sort();
  return files;
}

function distManifest(root) {
  const files = [];
  let totalBytes = 0;
  const aggregate = createHash('sha256');
  for (const rel of listFilesRelative(root)) {
    const bytes = readFileSync(path.join(root, rel));
    const digest = sha256(bytes);
    totalBytes += bytes.length;
    files.push({ path: rel, bytes: bytes.length, sha256: digest });
    aggregate.update(`${rel}\0${bytes.length}\0${digest}\n`);
  }
  return {
    fileCount: files.length,
    totalBytes,
    aggregateSha256: aggregate.digest('hex'),
    files,
  };
}

function taskCounts(changeName) {
  const file = path.join(repoRoot, 'openspec', 'changes', changeName, 'tasks.md');
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const checked = (text.match(/^- \[x\]/gm) || []).length;
  const unchecked = (text.match(/^- \[ \]/gm) || []).length;
  return { file, checked, unchecked, total: checked + unchecked };
}

function environmentInfo(extension = newDistExtension) {
  const pkg = safeReadJson(path.join(repoRoot, 'package.json')) || {};
  const pi = process.env.PI_CMD || wherePath('pi.cmd') || defaultPi;
  const rgPath = wherePath('rg.exe') || resolveRgPath();
  const fdPath = wherePath('fd.exe');
  return {
    platform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    hostname: os.hostname(),
    cpuModel: os.cpus()?.[0]?.model?.trim() || null,
    cpuCount: os.cpus()?.length || null,
    totalMemBytes: os.totalmem(),
    nodeVersion: process.version,
    pi: piVersionInfo(pi),
    packageVersion: pkg.version || null,
    releaseGitHead: gitRead(['rev-parse', 'HEAD']),
    releasePackageName: pkg.name || null,
    distExtension: extension,
    distManifest: distManifest(path.dirname(extension)),
    rg: { path: rgPath, ...(rgPath ? commandVersion(rgPath, ['--version']) : {}) },
    fd: { path: fdPath, ...(fdPath ? commandVersion(fdPath, ['--version']) : {}) },
    tempBase: samplePaths().base,
    samplesDir: SAMPLES_DIR,
    disk: diskInfo(),
    prerequisiteChanges: {
      'unify-worker-harness-runtime': taskCounts('unify-worker-harness-runtime'),
      'unify-tools-and-permission-modes': taskCounts('unify-tools-and-permission-modes'),
    },
    note: 'unify-tools-and-permission-modes 的第二项终端验收已由用户明确后移；其余勾选状态按 tasks.md 记录。',
  };
}

// ---------------------------------------------------------------------------
// Installed 0.5.0 baseline verification
// ---------------------------------------------------------------------------
function releaseTarballPath() {
  const candidates = [
    process.env.PI_FORGE_050_TARBALL,
    path.resolve(repoRoot, '../pi-forge/archive/2026-12-21-shell/release/pi-forge-harness-0.5.0.tgz'),
  ].filter(Boolean);
  return candidates.find(file => existsSync(file)) || null;
}

function compareTarballToInstalled(tarball, installedDistRoot) {
  if (!tarball) return { available: false };
  const tempDir = path.join(os.tmpdir(), `pi-forge-050-tarball-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(tempDir, { recursive: true });
    // Windows tar treats `C:/...` as a remote host; always pass an MSYS-style
    // path (the same workaround the 2026-12-21 release verification used).
    const tarPath = /^[A-Za-z]:[\\/]/.test(tarball) ? `/${tarball[0].toLowerCase()}${tarball.slice(2).replaceAll('\\', '/')}` : tarball;
    const extract = spawnSync('tar', ['-xzf', tarPath, '-C', tempDir], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    if (extract.status !== 0) {
      return { available: true, ok: false, error: `tar exit ${extract.status}: ${(extract.stderr || '').slice(0, 500)}`, tarball, tarPath };
    }
    const tgzDist = path.join(tempDir, 'package', 'dist');
    if (!existsSync(tgzDist)) return { available: true, ok: false, error: 'package/dist missing in tarball', tarball };
    const tgzManifest = distManifest(tgzDist);
    const installedManifest = distManifest(installedDistRoot);
    const tgzSet = new Map(tgzManifest.files.map(item => [item.path, item]));
    const instSet = new Map(installedManifest.files.map(item => [item.path, item]));
    const missing = [];
    const extra = [];
    const modified = [];
    for (const [file, entry] of tgzSet) {
      const other = instSet.get(file);
      if (!other) missing.push(file);
      else if (other.bytes !== entry.bytes || other.sha256 !== entry.sha256) modified.push(file);
    }
    for (const file of instSet.keys()) if (!tgzSet.has(file)) extra.push(file);
    return {
      available: true,
      ok: missing.length === 0 && extra.length === 0 && modified.length === 0,
      tarball,
      tarballSha256: sha256(readFileSync(tarball)),
      tgzDistFiles: tgzManifest.fileCount,
      installedDistFiles: installedManifest.fileCount,
      tgzAggregateSha256: tgzManifest.aggregateSha256,
      installedAggregateSha256: installedManifest.aggregateSha256,
      missing: missing.slice(0, 10),
      extra: extra.slice(0, 10),
      modified: modified.slice(0, 10),
      missingCount: missing.length,
      extraCount: extra.length,
      modifiedCount: modified.length,
    };
  } catch (error) {
    return { available: true, ok: false, error: String(error?.message || error), tarball };
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function verifyInstalled050({ freeze = false } = {}) {
  const extensionPath = installed050Extension;
  const problems = [];
  if (!existsSync(extensionPath)) {
    return { ok: false, extensionPath, problems: [`missingExtension:${extensionPath}`] };
  }
  const distRoot = path.dirname(extensionPath);
  const packageRoot = path.resolve(distRoot, '..');
  const pkg = safeReadJson(path.join(packageRoot, 'package.json'));
  if (!pkg) problems.push('packageJsonMissing');
  if (pkg?.name !== 'pi-forge-harness') problems.push(`packageName:${pkg?.name}`);
  if (pkg?.version !== '0.5.0') problems.push(`packageVersion:${pkg?.version}`);
  const manifest = {
    schema: 'pi-forge-native-project-bench/baseline-050@1',
    createdAt: new Date().toISOString(),
    packageName: pkg?.name || null,
    packageVersion: pkg?.version || null,
    packageRoot,
    extensionPath,
    distRoot,
    ...distManifest(distRoot),
  };
  const manifestFile = path.join(BENCH_ARCHIVE, 'baseline-0.5.0.manifest.json');
  let frozen = safeReadJson(manifestFile);
  if (!frozen || freeze) {
    writeJson(manifestFile, manifest);
    frozen = manifest;
  }
  if (frozen.aggregateSha256 !== manifest.aggregateSha256) {
    problems.push(`installedAggregateMatchesFrozen:${manifest.aggregateSha256}!=${frozen.aggregateSha256}`);
  }
  if (frozen.fileCount !== manifest.fileCount) problems.push(`fileCount:${manifest.fileCount}!=${frozen.fileCount}`);
  const tarball = releaseTarballPath();
  const tarballCheck = compareTarballToInstalled(tarball, distRoot);
  if (tarballCheck.available && !tarballCheck.ok) {
    problems.push(`tarballMismatch:${tarballCheck.error || [...tarballCheck.missing, ...tarballCheck.extra, ...tarballCheck.modified].slice(0, 3).join(',')}`);
  }
  return {
    ok: problems.length === 0,
    problems,
    extensionPath,
    packageRoot,
    packageName: pkg?.name || null,
    packageVersion: pkg?.version || null,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    aggregateSha256: manifest.aggregateSha256,
    frozenManifestPath: manifestFile,
    tarballCheck,
  };
}

// ---------------------------------------------------------------------------
// Stage: samples (task 1.1)
// ---------------------------------------------------------------------------
function stageSamples(options) {
  const only = csv(options.samples);
  const force = asBool(options.force);
  ensureDir(BENCH_ARCHIVE);
  ensureDir(SAMPLES_DIR);
  ensureDir(RESULTS_DIR);
  const env = environmentInfo();
  writeJson(path.join(BENCH_ARCHIVE, 'environment.json'), {
    schema: 'pi-forge-native-project-bench/environment@1',
    generatedAt: new Date().toISOString(),
    ...env,
  });
  const baseline = verifyInstalled050({ freeze: true });
  writeJson(path.join(BENCH_ARCHIVE, 'baseline-0.5.0.json'), baseline);
  const index = ensureAllSamples({ force, only, verify: true });
  const summary = {
    stage: 'samples',
    ok: baseline.ok && Object.values(index.samples).every(item => item.verified?.ok !== false),
    baseline,
    generator: { id: GENERATOR, seed: SEED, bytesPerFile: 1024 },
    samples: index.samples,
    environmentPath: path.join(BENCH_ARCHIVE, 'environment.json'),
    baselinePath: path.join(BENCH_ARCHIVE, 'baseline-0.5.0.json'),
    index: path.join(SAMPLES_DIR, 'index.json'),
  };
  writeJson(path.join(RESULTS_DIR, 'samples.json'), summary);
  console.log(JSON.stringify({
    stage: 'samples',
    ok: summary.ok,
    baseline: {
      ok: baseline.ok,
      version: baseline.packageVersion,
      extensionPath: baseline.extensionPath,
      aggregateSha256: baseline.aggregateSha256,
      fileCount: baseline.fileCount,
      tarball: baseline.tarballCheck?.available ? { ok: baseline.tarballCheck.ok, sha256: baseline.tarballCheck.tarballSha256 } : null,
      problems: baseline.problems,
    },
    samples: Object.fromEntries(Object.entries(index.samples).map(([id, sample]) => [id, {
      root: sample.root,
      manifestPath: sample.manifestPath,
      fileCount: sample.fileCount,
      totalBaseBytes: sample.totalBaseBytes,
      known: sample.known,
      verified: sample.verified?.ok,
      problems: sample.verified?.problems || [],
    }])),
    index: summary.index,
  }, null, 2));
  if (!summary.ok) process.exitCode = 1;
  return summary;
}

// ---------------------------------------------------------------------------
// Query definitions and known-answer validation
// ---------------------------------------------------------------------------
function withoutFollow(args) {
  const { follow, ...rest } = args;
  return rest;
}

function makeQuery(sample, spec) {
  return {
    sampleId: sample.id,
    sampleRoot: sample.root,
    ...spec,
    forgeArgs: spec.forgeArgs,
    nativeArgs: withoutFollow(spec.forgeArgs),
    argsForSource(sourceId) {
      return sourceId === 'native-pi' ? this.nativeArgs : this.forgeArgs;
    },
    directTool: spec.directTool || null,
  };
}

function scanImportEntries(root, files) {
  const entries = [];
  for (const entry of files) {
    const bytes = readFileSync(path.join(root, entry.path));
    const lines = bytes.toString('utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (line.includes(IMPORT_TOKEN)) entries.push({ path: entry.path, line: index + 1, text: line });
    });
  }
  return entries;
}

function buildQueryDefs(sample) {
  const { id, manifest } = sample;
  const known = manifest.known;
  if (id === '179-ts') {
    const importEntries = scanImportEntries(sample.root, manifest.files);
    const importSet = new Set(importEntries.map(entry => `${entry.path}:${entry.line}`));
    const importSummary = summarizeEntries(importEntries);
    return [
      makeQuery(sample, {
        id: 'grep-no-hit',
        description: 'literal missing token, *.ts, follow=false, complete',
        toolName: 'grep',
        forgeArgs: { pattern: NO_HIT_TOKEN, path: '.', glob: '*.ts', literal: true, follow: false },
        kind: 'complete-no-hit',
        directTool: 'grep',
        expected: {
          matchCount: 0, entries: [],
          scanFilesExpected: manifest.fileCount, scanBytesExpected: manifest.totalBaseBytes,
        },
        threshold: '179-ts',
      }),
      makeQuery(sample, {
        id: 'grep-import-limit-5',
        description: 'literal import, *.ts, follow=false, limit 5 partial',
        toolName: 'grep',
        forgeArgs: { pattern: IMPORT_TOKEN, path: '.', glob: '*.ts', literal: true, follow: false, limit: 5 },
        kind: 'partial-limit-5-grep',
        directTool: null,
        expected: {
          matchCount: 5, allowedEntryKeys: importSet, expectedLines: importSummary.count,
          token: IMPORT_TOKEN,
        },
        threshold: '179-ts',
      }),
      makeQuery(sample, {
        id: 'find-complete-ts',
        description: 'find *.ts complete over 179 TS snapshot with native control',
        toolName: 'find',
        forgeArgs: { pattern: '*.ts', path: '.', follow: false, limit: 1000 },
        kind: 'find-complete',
        directTool: 'find',
        expected: {
          count: known.findTs.count,
          pathDigest: known.findTs.pathDigest,
          paths: manifest.files.map(entry => entry.path).sort(),
          readFilesExpected: 0,
        },
        threshold: '179-ts',
      }),
    ];
  }
  const treeCompleteScan = {
    scanFilesExpected: manifest.fileCount,
    scanBytesExpected: manifest.totalBaseBytes,
  };
  if (id === 'tree-500') {
    return [
      makeQuery(sample, {
        id: 'grep-no-hit',
        description: 'complete no-hit on 500-file ordinary tree',
        toolName: 'grep',
        forgeArgs: { pattern: NO_HIT_TOKEN, path: '.', literal: true, follow: false },
        kind: 'complete-no-hit',
        directTool: 'grep',
        expected: { matchCount: 0, entries: [], ...treeCompleteScan },
        threshold: '500-complete',
      }),
      makeQuery(sample, {
        id: 'grep-sparse-complete',
        description: 'complete sparse matches on 500-file ordinary tree',
        toolName: 'grep',
        forgeArgs: { pattern: SPARSE_TOKEN, path: '.', literal: true, follow: false },
        kind: 'complete-matches',
        directTool: 'grep',
        expected: { matchCount: known.sparse.count, ...known.sparse, ...treeCompleteScan },
        threshold: '500-complete',
      }),
    ];
  }
  if (id === 'tree-10000') {
    return [
      makeQuery(sample, {
        id: 'grep-no-hit',
        description: 'complete no-hit on 10k-file ordinary tree',
        toolName: 'grep',
        forgeArgs: { pattern: NO_HIT_TOKEN, path: '.', literal: true, follow: false },
        kind: 'complete-no-hit',
        directTool: 'grep',
        expected: { matchCount: 0, entries: [], ...treeCompleteScan },
        threshold: '10k-complete',
      }),
      makeQuery(sample, {
        id: 'grep-sparse-complete',
        description: 'complete sparse matches on 10k-file ordinary tree',
        toolName: 'grep',
        forgeArgs: { pattern: SPARSE_TOKEN, path: '.', literal: true, follow: false },
        kind: 'complete-matches',
        directTool: 'grep',
        expected: { matchCount: known.sparse.count, ...known.sparse, ...treeCompleteScan },
        threshold: '10k-complete',
      }),
      makeQuery(sample, {
        id: 'grep-dense-limit-5',
        description: 'dense early-stop limit 5 on 10k-file ordinary tree',
        toolName: 'grep',
        forgeArgs: { pattern: DENSE_TOKEN, path: '.', literal: true, follow: false, limit: 5 },
        kind: 'partial-limit-5-grep',
        directTool: null,
        expected: {
          matchCount: 5,
          expectedEntries: known.dense.firstFive,
          densePathDigest: known.dense.pathDigest,
          denseEntryDigest: known.dense.entryDigest,
          token: DENSE_TOKEN,
        },
        threshold: 'dense-10k',
      }),
      makeQuery(sample, {
        id: 'find-limit-5',
        description: 'find early-stop limit 5 on 10k-file ordinary tree',
        toolName: 'find',
        forgeArgs: { pattern: '*.txt', path: '.', follow: false, limit: 5 },
        kind: 'partial-limit-5-find',
        directTool: null,
        expected: { matchCount: 5 },
        threshold: 'find-10k',
      }),
    ];
  }
  if (id === 'tree-100000') {
    return [
      makeQuery(sample, {
        id: 'grep-no-hit',
        description: 'complete no-hit on 100k x 1KiB ordinary tree (warmup + 3)',
        toolName: 'grep',
        forgeArgs: { pattern: NO_HIT_TOKEN, path: '.', literal: true, follow: false },
        kind: 'complete-no-hit',
        directTool: 'grep',
        expected: { matchCount: 0, entries: [], ...treeCompleteScan },
        threshold: '100k-no-hit',
        defaultRuns: 3,
      }),
    ];
  }
  if (id === 'tree-427') {
    return [
      makeQuery(sample, {
        id: 'grep-hits-739',
        description: '427-file replacement for user 427-file/739-hit sample; explicit limit 1000',
        toolName: 'grep',
        forgeArgs: { pattern: SUB427_TOKEN, path: '.', literal: true, follow: false, limit: 1000 },
        kind: 'replacement-hits',
        directTool: 'grep',
        expected: {
          matchCount: known.matches.count, ...known.matches, defaultLimit: DEFAULT_LIMIT,
          ...treeCompleteScan,
        },
        threshold: 'replacement',
        limitRaised: 1000,
      }),
    ];
  }
  if (id === 'tree-8643') {
    return [
      makeQuery(sample, {
        id: 'grep-hits-258',
        description: '8643-file replacement for user 8643-file/258-hit sample; explicit limit 1000',
        toolName: 'grep',
        forgeArgs: { pattern: SUB8643_TOKEN, path: '.', literal: true, follow: false, limit: 1000 },
        kind: 'replacement-hits',
        directTool: 'grep',
        expected: {
          matchCount: known.matches.count, ...known.matches, defaultLimit: DEFAULT_LIMIT,
          ...treeCompleteScan,
        },
        threshold: 'replacement',
        limitRaised: 1000,
      }),
    ];
  }
  throw new Error(`no query definitions for sample ${id}`);
}

function resultIsComplete(sourceId, run) {
  if (run.isError) return false;
  if (sourceId === 'rg-direct') return run.result.complete === true;
  const raw = run.result.rawDetails;
  if (sourceId.startsWith('forge')) {
    if (raw && typeof raw.complete === 'boolean') return raw.complete === true && raw.truncated !== true;
    return /completed: scope exhausted|No matches found/i.test(run.result.text || '')
      && !/\bpartial:|\btimeout:|\bcancelled:|\bfailed:|unconfirmed/i.test(run.result.text || '');
  }
  // native Pi: detect its own output limit footers.
  if (raw?.matchLimitReached != null || raw?.truncation?.truncated === true) return false;
  if (/\[\d+ (?:matches|files) limit reached|\[Truncated:|limit reached/i.test(run.result.text || '')) return false;
  return true;
}

function resultIsPartialMarker(sourceId, run) {
  if (sourceId === 'rg-direct') return false;
  const raw = run.result.rawDetails;
  if (sourceId.startsWith('forge')) {
    if (raw && typeof raw.truncated === 'boolean') return raw.truncated === true || raw.status === 'partial';
    return /\bpartial:/i.test(run.result.text || '');
  }
  if (raw?.matchLimitReached != null) return true;
  return /limit reached|\[Truncated:/i.test(run.result.text || '');
}

function canonicalKeys(entries) {
  return sortEntries(entries).map(entry => `${entry.path}:${entry.line}`);
}

function canonicalContentKeys(entries) {
  return sortEntries(entries).map(entry =>
    `${entry.path}:${entry.line}:${normalizeEntryText(entry.text) ?? ''}`);
}

/** Effective body-file reads: main-thread probe (fs async/sync), worker-thread
 * probe delta summaries (fs sync/async + diagnostics_channel win-read), and
 * Forge's own fastPathStats metadata are merged conservatively (max of worker
 * sources), so worker reads are never hidden by a missing metadata field. */
function effectiveReads(run) {
  const probeReads = run.probe?.candidateBodyReadCount;
  const metaWorkerReads = run.result?.fastPathStats?.readFiles;
  const probeWorkerReads = run.probe?.workerProbe?.summaries > 0
    ? run.probe.workerProbe.candidateBodyReadCount
    : null;
  const workerCandidates = [metaWorkerReads, probeWorkerReads].filter(value => value != null);
  const workerReads = workerCandidates.length ? Math.max(...workerCandidates) : null;
  const metaWorkerBytes = run.result?.fastPathStats?.readBytes;
  const probeWorkerBytes = run.probe?.workerProbe?.summaries > 0 ? run.probe.workerProbe.bytesRead : null;
  const workerBytesCandidates = [metaWorkerBytes, probeWorkerBytes].filter(value => value != null);
  const workerBytes = workerBytesCandidates.length ? Math.max(...workerBytesCandidates) : null;
  // An idle worker can report zero even when the main thread read the entire tree.
  const bytesRead = probeReads > 0 && !workerReads ? run.probe.bytesRead : workerBytes;
  if (probeReads != null && workerReads != null) {
    // probe=0 with worker reads means everything ran on the worker thread;
    // only reads counted on BOTH sides indicate genuinely mixed accounting.
    return {
      readFiles: Math.max(probeReads, workerReads),
      mainThread: probeReads,
      workerThread: workerReads,
      workerMetadata: metaWorkerReads ?? null,
      workerProbe: probeWorkerReads ?? null,
      bytesRead,
      mixed: probeReads > 0 && workerReads > 0,
    };
  }
  if (probeReads != null) return { readFiles: probeReads, mainThread: probeReads, workerThread: null, workerMetadata: metaWorkerReads ?? null, workerProbe: probeWorkerReads ?? null, bytesRead, mixed: false };
  if (workerReads != null) return { readFiles: workerReads, mainThread: null, workerThread: workerReads, workerMetadata: metaWorkerReads ?? null, workerProbe: probeWorkerReads ?? null, bytesRead: workerBytes, mixed: false };
  return { readFiles: null, mainThread: null, workerThread: null, workerMetadata: null, workerProbe: null, bytesRead: null, mixed: false };
}

/** Verifies each reported entry one by one against the sample ground truth:
 * path:line must exist AND the reported line content must match the known
 * line text (content-level verification, not just line numbers). */
function verifyEntriesIndividually(entries, queryDef, sourceId, violations) {
  const expected = queryDef.expected;
  if (sourceId === 'rg-direct') return;
  const hasTruth = Boolean(
    expected?.entryContentDigest
    || expected?.token
    || queryDef.kind === 'find-complete'
    || queryDef.kind === 'partial-limit-5-find',
  );
  if (!hasTruth) return;
  const sampleRoot = queryDef.sampleRoot;
  let checked = 0;
  for (const entry of entries) {
    const rel = String(entry.path || '').replaceAll('\\', '/');
    if (rel.includes('..') || path.isAbsolute(rel)) {
      violations.push(`ENTRY_PATH_ESCAPE:${rel.slice(0, 80)}`);
      continue;
    }
    const abs = path.join(sampleRoot, rel);
    if (!isUnder(sampleRoot, abs) || !existsSync(abs)) {
      violations.push(`ENTRY_FILE_MISSING:${rel.slice(0, 80)}`);
      continue;
    }
    if (queryDef.toolName === 'grep') {
      const line = Number(entry.line);
      if (!Number.isInteger(line) || line < 1) {
        violations.push(`ENTRY_BAD_LINE:${rel}:${entry.line}`);
        continue;
      }
      const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
      const actualText = lines[line - 1] ?? null;
      if (actualText === null) {
        violations.push(`ENTRY_LINE_RANGE:${rel}:${line}`);
        continue;
      }
      const reported = normalizeEntryText(entry.text);
      if (reported !== undefined) {
        if (reported !== actualText.replace(/\r$/, '')) {
          violations.push(`ENTRY_TEXT_MISMATCH:${rel}:${line}`);
          continue;
        }
      } else if (expected?.token && !actualText.includes(expected.token)) {
        violations.push(`ENTRY_TOKEN_MISSING:${rel}:${line}`);
        continue;
      } else if (!expected?.token && !actualText.includes(queryDef?.expected?.token ?? '')) {
        // No text and no token contract: line presence is the only check.
      }
    } else if (!/\.txt$/i.test(rel) && queryDef.kind !== 'find-complete') {
      violations.push(`FIND_NON_TXT:${rel}`);
    } else if (queryDef.kind === 'find-complete' && !expected.paths.includes(rel)) {
      violations.push(`FIND_UNKNOWN_PATH:${rel.slice(0, 80)}`);
    }
    checked++;
  }
  if (expected?.entryContentDigest) {
    const actualDigest = sha256(canonicalContentKeys(entries).join('\n'));
    if (actualDigest !== expected.entryContentDigest) violations.push('ENTRY_CONTENT_DIGEST_MISMATCH');
  }
  if (expected?.token) {
    const bad = entries.filter(entry => {
      const text = normalizeEntryText(entry.text);
      return text !== undefined && !text.includes(expected.token);
    });
    if (bad.length) violations.push(`ENTRY_TOKEN_MISSING:${bad.length}`);
  }
  return checked;
}

function validateRun(queryDef, sourceId, run) {
  const violations = [];
  const result = run.result;
  const entries = sortEntries(result.entries || []);
  const paths = [...new Set(result.paths || [])].sort();
  if (run.isError) violations.push('TOOL_ERROR');
  if (sourceId === 'forge-new') {
    if (result?.native !== undefined && typeof result.native !== 'boolean') {
      violations.push(`NATIVE_METADATA_INVALID:${result?.native}`);
    }
    const fastPath = result?.fastPath;
    if (fastPath !== 'active' && fastPath !== 'fallback') {
      violations.push(`FASTPATH_METADATA_INVALID:${fastPath}`);
    } else if (fastPath === 'fallback' && !(typeof result.fastPathReason === 'string' && result.fastPathReason.trim())) {
      violations.push('FASTPATH_REASON_MISSING');
    }
    const stats = result?.fastPathStats;
    if (!stats || typeof stats !== 'object') {
      violations.push('FASTPATH_STATS_MISSING');
    } else {
      for (const key of ['readFiles', 'readBytes']) {
        const value = stats[key];
        if (!(Number.isFinite(value) && value >= 0)) {
          violations.push(`FASTPATH_STATS_${key.toUpperCase()}_INVALID:${value}`);
        }
      }
    }
  }

  if (queryDef.kind === 'complete-no-hit') {
    if (!resultIsComplete(sourceId, run)) violations.push('INCOMPLETE');
    if (result.matchCount !== 0 || entries.length !== 0) violations.push(`NO_HIT_MATCHES:${result.matchCount}/${entries.length}`);
    if (sourceId === 'rg-direct') {
      if (run.exitCode !== 1) violations.push(`RG_NO_HIT_EXIT:${run.exitCode}`);
      if ((run.stderr || '').trim()) violations.push('RG_STDERR');
    } else if (!/No (?:matches|files) found/i.test(result.text || '') && !/completed:/i.test(result.text || '')) {
      violations.push('NO_HIT_TEXT_MISSING');
    }
    verifyEntriesIndividually(entries, queryDef, sourceId, violations);
  } else if (queryDef.kind === 'complete-matches' || queryDef.kind === 'replacement-hits') {
    if (!resultIsComplete(sourceId, run)) violations.push('INCOMPLETE');
    const expected = queryDef.expected;
    if (result.matchCount !== expected.matchCount) violations.push(`MATCH_COUNT:${result.matchCount}!=${expected.matchCount}`);
    const summary = summarizeEntries(entries);
    if (summary.count !== expected.count) violations.push(`ENTRY_COUNT:${summary.count}!=${expected.count}`);
    if (summary.pathCount !== expected.pathCount) violations.push(`PATH_COUNT:${summary.pathCount}!=${expected.pathCount}`);
    if (summary.entryDigest !== expected.entryDigest) violations.push('ENTRY_DIGEST_MISMATCH');
    if (summary.entryContentDigest !== expected.entryContentDigest) violations.push('ENTRY_CONTENT_DIGEST_MISMATCH');
    if (summary.pathDigest !== expected.pathDigest) violations.push('PATH_DIGEST_MISMATCH');
    verifyEntriesIndividually(entries, queryDef, sourceId, violations);
    if (queryDef.kind === 'replacement-hits') {
      if (!(queryDef.forgeArgs.limit > expected.count)) violations.push(`LIMIT_NOT_RAISED:${queryDef.forgeArgs.limit}<=${expected.count}`);
      const outputBytes = result.outputBytes ?? result.textBytes;
      if (sourceId.startsWith('forge') && !(outputBytes < MAX_OUTPUT_BYTES)) {
        violations.push(`OUTPUT_BYTES_OVER_CAP:${outputBytes}`);
      }
      if (sourceId === 'native-pi' && (result.textBytes || 0) >= 51200) {
        violations.push(`NATIVE_OUTPUT_CAP_REACHED:${result.textBytes}`);
      }
      if (sourceId === 'rg-direct' && (run.stderr || '').trim()) violations.push('RG_STDERR');
    }
    if (sourceId === 'rg-direct' && run.exitCode !== 0) violations.push(`RG_EXIT:${run.exitCode}`);
  } else if (queryDef.kind === 'partial-limit-5-grep') {
    if (result.matchCount !== 5) violations.push(`LIMIT5_MATCHES:${result.matchCount}`);
    if (entries.length !== 5) violations.push(`LIMIT5_ENTRIES:${entries.length}`);
    if (!resultIsPartialMarker(sourceId, run)) violations.push('LIMIT5_MISSING_PARTIAL_MARKER');
    // Per-entry verification against the sample ground truth (path:line:text).
    verifyEntriesIndividually(entries, queryDef, sourceId, violations);
    if (queryDef.expected.expectedEntries) {
      const actualKeys = canonicalContentKeys(entries);
      const expectedKeys = canonicalContentKeys(queryDef.expected.expectedEntries);
      const contentKeysEqual = actualKeys.length === expectedKeys.length
        && actualKeys.every((key, i) => key === expectedKeys[i]);
      const nativeOrder = sourceId === 'forge-new' && run.result?.native === true;
      if ((sourceId === 'forge-new' && !nativeOrder) || sourceId === 'forge-0.5.0') {
        if (!contentKeysEqual) violations.push('DENSE_FIRST_FIVE_MISMATCH');
      } else {
        // Native rg/Pi streams parallel output in arrival order. Check every
        // returned row against the frozen workload, not traversal order.
        if (new Set(actualKeys).size !== 5) violations.push('DENSE_DUPLICATE_ROW');
        for (const entry of entries) {
          const match = /^tree\/d(\d+)\/file-(\d{5})\.txt$/.exec(entry.path.split(path.sep).join('/'));
          const index = Number(match?.[2]);
          if (!match || index >= 10000 || index % 10 !== 0 || Number(match[1]) !== Math.floor(index / 100) ||
              entry.line !== 1 || !entry.text.includes(DENSE_TOKEN)) violations.push('DENSE_INVALID_ROW');
        }
      }
    }
    if (queryDef.expected.allowedEntryKeys) {
      const keys = canonicalKeys(entries);
      const bad = keys.filter(key => !queryDef.expected.allowedEntryKeys.has(key));
      if (bad.length) violations.push(`LIMIT5_UNKNOWN_ENTRY:${bad.slice(0, 3).join(',')}`);
    }
  } else if (queryDef.kind === 'partial-limit-5-find') {
    if (result.matchCount !== 5) violations.push(`FIND_LIMIT5:${result.matchCount}`);
    if (paths.length !== 5) violations.push(`FIND_PATHS:${paths.length}`);
    if (new Set(paths).size !== paths.length) violations.push('FIND_DUPLICATE_PATHS');
    for (const p of paths) if (!/\.txt$/i.test(p)) violations.push(`FIND_NON_TXT:${p}`);
    verifyEntriesIndividually(entries, queryDef, sourceId, violations);
    if (!resultIsPartialMarker(sourceId, run)) violations.push('FIND_MISSING_PARTIAL_MARKER');
    const reads = effectiveReads(run);
    if (reads.readFiles !== null && reads.readFiles > 0) violations.push(`FIND_BODY_READ:${reads.readFiles}`);
    if (sourceId.startsWith('forge') && run.probe?.listedEntries != null && !(run.probe.listedEntries < TARGET_FIND_ENUM)) {
      // Recorded as a violation on the source; the gate also checks the new engine specifically.
      violations.push(`FIND_ENUM_OVER_${TARGET_FIND_ENUM}:${run.probe.listedEntries}`);
    }
  } else if (queryDef.kind === 'find-complete') {
    if (!resultIsComplete(sourceId, run)) violations.push('INCOMPLETE');
    const expected = queryDef.expected;
    if (result.matchCount !== expected.count) violations.push(`FIND_COUNT:${result.matchCount}!=${expected.count}`);
    if (paths.length !== expected.count) violations.push(`FIND_PATH_COUNT:${paths.length}!=${expected.count}`);
    const digest = sha256(paths.join('\n'));
    if (digest !== expected.pathDigest) violations.push('FIND_PATH_DIGEST_MISMATCH');
    verifyEntriesIndividually(entries, queryDef, sourceId, violations);
    if (sourceId === 'rg-direct' && run.exitCode !== 0) violations.push(`RG_EXIT:${run.exitCode}`);
    const reads = effectiveReads(run);
    if (reads.readFiles !== null && reads.readFiles > 0) violations.push(`FIND_BODY_READ:${reads.readFiles}`);
  } else {
    violations.push(`UNKNOWN_KIND:${queryDef.kind}`);
  }
  // Complete scans must have actually read the whole scope: prefer the
  // engine's own fastPathStats (covers worker-thread reads), fall back to
  // the main-thread probe count when the metadata is absent.
  if (['complete-no-hit', 'complete-matches', 'replacement-hits'].includes(queryDef.kind)
    && sourceId.startsWith('forge')) {
    const expectedFiles = queryDef.expected.scanFilesExpected;
    const expectedBytes = queryDef.expected.scanBytesExpected;
    if (run.result?.native === true) {
      // Ordinary native path: rg scans file bodies in its own process, so the
      // Node preload probe cannot count those reads. It must still show no
      // host-side body pre-read; exact result-set digests above prove coverage.
      const probeReads = run.probe?.candidateBodyReadCount;
      if (probeReads != null && probeReads > 0) {
        violations.push(`NATIVE_HOST_BODY_READ:${probeReads}`);
      }
    } else if (expectedFiles != null) {
      const reads = effectiveReads(run);
      if (reads.readFiles != null) {
        if (reads.readFiles !== expectedFiles) {
          violations.push(`SCAN_READ_FILES:${reads.readFiles}!=${expectedFiles}`);
        }
        if (expectedBytes != null && reads.bytesRead != null && reads.bytesRead !== expectedBytes) {
          violations.push(`SCAN_READ_BYTES:${reads.bytesRead}!=${expectedBytes}`);
        }
        if (reads.mixed) violations.push(`READ_ACCOUNTING_MIXED:probe=${reads.mainThread},fastPath=${reads.workerThread}`);
      } else if (expectedFiles <= 500) {
        // Small trees: preload instrumentation is authoritative and cheap.
        const probeReads = run.probe?.candidateBodyReadCount;
        if (probeReads != null && probeReads !== expectedFiles) {
          violations.push(`SCAN_PROBE_READ_FILES:${probeReads}!=${expectedFiles}`);
        }
      }
    }
  }
  return [...new Set(violations)];
}

function failedRunFromError(error, sourceId, queryDef, roundIndex, fallbackArgs) {
  return {
    round: roundIndex,
    toolName: queryDef.toolName,
    expectedToolName: queryDef.toolName,
    args: fallbackArgs,
    isError: true,
    durationMs: null,
    observerDurationMs: null,
    turnMs: error?.elapsedMs ?? null,
    manualWaitMs: 0,
    confirms: error?.confirms || [],
    error: String(error?.message || error),
    errorCode: error?.code || 'DRIVER_ERROR',
    result: {
      text: error?.stderr ? `DRIVER_ERROR: ${error.message}\n${error.stderr.slice(-1000)}` : `DRIVER_ERROR: ${error?.message || error}`,
      textBytes: 0,
      textSha256: sha256(Buffer.from('')),
      details: null,
      rawDetails: null,
      matchCount: 0,
      paths: [],
      entries: [],
      isError: true,
      complete: false,
      truncated: false,
      outputBytes: 0,
    },
    probe: aggregateEmptyProbe(),
    sourceId,
  };
}

function aggregateEmptyProbe() {
  return {
    spawns: [], allSpawnCount: 0, searchProcessCount: 0, opens: [], contentReadFiles: [], contentReadCount: 0,
    candidateBodyReadFiles: [], candidateBodyReadCount: 0, readOps: 0, bytesRead: 0, listEvents: [], listedEntries: 0,
    probeScope: 'empty',
  };
}

// ---------------------------------------------------------------------------
// Summary/gate helpers
// ---------------------------------------------------------------------------
function ratio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 1000;
}

function summarizeSource({ sourceId, warmupRun, measuredRuns, warmupViolations, measuredViolations, session, queryDef }) {
  const durations = measuredRuns.map(run => run.durationMs).filter(value => Number.isFinite(value));
  const processValues = measuredRuns.map(run => run.probe?.searchProcessCount ?? null);
  const bodyReadValues = measuredRuns.map(run => effectiveReads(run).readFiles);
  const mainReadValues = measuredRuns.map(run => run.probe?.candidateBodyReadCount ?? null);
  const workerReadValues = measuredRuns.map(run => run.result?.fastPathStats?.readFiles ?? null);
  const workerByteValues = measuredRuns.map(run => run.result?.fastPathStats?.readBytes ?? null);
  const contentReadValues = measuredRuns.map(run => run.probe?.contentReadCount ?? null);
  const winReadBytesValues = measuredRuns.map(run => run.probe?.winRead?.bytes ?? null);
  const winReadFilesValues = measuredRuns.map(run => run.probe?.winRead?.files ?? null);
  const winReadEventsValues = measuredRuns.map(run => run.probe?.winRead?.readEnd ?? null);
  const workerProbeReadValues = measuredRuns.map(run => run.probe?.workerProbe?.summaries > 0 ? run.probe.workerProbe.candidateBodyReadCount : null);
  const listValues = measuredRuns.map(run => run.probe?.listedEntries ?? null);
  const manualWaitValues = measuredRuns.map(run => Number(run.manualWaitMs) || 0);
  const violationList = [];
  for (const [index, violations] of measuredViolations.entries()) {
    for (const violation of violations) violationList.push(`round${index + 1}:${violation}`);
    if (measuredRuns[index]?.errorCode) violationList.push(`round${index + 1}:${measuredRuns[index].errorCode}`);
  }
  const warmupViolationList = [];
  for (const violation of warmupViolations || []) warmupViolationList.push(`warmup:${violation}`);
  if (warmupRun?.errorCode) warmupViolationList.push(`warmup:${warmupRun.errorCode}`);
  const stats = summarizeDurations(durations);
  const fastPathValues = measuredRuns.map(run => run.result?.fastPath ?? null);
  const fastPathReasons = measuredRuns.map(run => run.result?.fastPathReason ?? null);
  const nativeValues = measuredRuns.map(run => run.result?.native ?? null);
  const fallbackReasons = measuredRuns.map(run => run.result?.fallbackReason ?? null);
  const maxOf = values => values.some(value => value != null) ? Math.max(...values.filter(value => value != null)) : null;
  return {
    sourceId,
    queryId: queryDef.id,
    sampleId: queryDef.sampleId,
    args: queryDef.argsForSource(sourceId),
    stats,
    native: {
      states: nativeValues,
      active: nativeValues.every(value => value === true),
      fallbackReasons,
    },
    fastPath: {
      states: fastPathValues,
      reasons: fastPathReasons,
      active: fastPathValues.every(state => state === 'active'),
      probeScope: measuredRuns.map(run => run.probeScope ?? run.probe?.probeScope ?? null),
      workerReadStats: {
        maxReadFiles: maxOf(workerReadValues),
        readFilesValues: workerReadValues,
        maxReadBytes: maxOf(workerByteValues),
        readBytesValues: workerByteValues,
      },
    },
    processStats: {
      max: processValues.some(value => value != null) ? Math.max(...processValues.filter(value => value != null)) : null,
      min: processValues.some(value => value != null) ? Math.min(...processValues.filter(value => value != null)) : null,
      values: processValues,
    },
    readStats: {
      maxCandidateBodyRead: maxOf(bodyReadValues),
      candidateBodyReadValues: bodyReadValues,
      mainThreadReadValues: mainReadValues,
      workerThreadReadValues: workerReadValues,
      workerProbeReadValues,
      winReadBytesValues,
      winReadFilesValues,
      winReadReadEndValues: winReadEventsValues,
      maxWinReadBytes: maxOf(winReadBytesValues),
      maxWinReadFiles: maxOf(winReadFilesValues),
      maxWorkerProbeRead: maxOf(workerProbeReadValues),
      maxContentRead: maxOf(contentReadValues),
      contentReadValues,
    },
    listStats: {
      maxListedEntries: listValues.some(value => value != null) ? Math.max(...listValues.filter(value => value != null)) : null,
      values: listValues,
    },
    manualWait: {
      totalMs: manualWaitValues.reduce((sum, value) => sum + value, 0),
      values: manualWaitValues,
      confirmCount: measuredRuns.reduce((sum, run) => sum + (run.confirms?.length || 0), 0),
    },
    warmup: warmupRun ? compactRun(warmupRun) : null,
    measured: measuredRuns.map(run => compactRun(run)),
    correctness: {
      pass: violationList.length === 0 && warmupViolationList.length === 0,
      measuredViolations: [...new Set(violationList)],
      warmupViolations: [...new Set(warmupViolationList)],
    },
    session: session || null,
  };
}

function firstOf(list) {
  return list.length ? list[0] : null;
}

function isTimeoutRun(run) {
  if (!run) return false;
  if (run.errorCode && /TIMEOUT/i.test(String(run.errorCode))) return true;
  return run.result?.isError === true && /^timeout:/i.test(run.result?.text || '');
}

function evaluateThresholds({ queryDef, sources, mode }) {
  const newf = sources['forge-new'];
  const base = sources['forge-0.5.0'];
  const rg = sources['rg-direct'];
  const gateViolations = [];
  const notes = [];
  const target = {};
  const separateFindings = [];
  const expectedRounds = queryDef.defaultRuns ?? 10;
  const completeControlThreshold = queryDef.threshold === '500-complete' || queryDef.threshold === '10k-complete';

  if (!newf) {
    gateViolations.push('MISSING_NEW_ENGINE');
    return { gateViolations, notes, target, separateFindings, hardGatePass: false };
  }

  // Same-condition controls are gated for correctness too. For 100k the
  // 0.5.0 reference may itself time out: list that separately (controlFindings
  // + notes) instead of hiding it or letting it mask the candidate hard gate.
  const gateControlCorrectness = (sourceId, source) => {
    if (!source) return;
    const is100kBaseline = queryDef.threshold === '100k-no-hit' && sourceId === 'forge-0.5.0';
    const timeoutRuns = [];
    if (is100kBaseline) {
      const entries = [['warmup', source.warmup], ...source.measured.map((run, index) => [`round${index + 1}`, run])];
      for (const [phase, run] of entries) {
        if (isTimeoutRun(run)) timeoutRuns.push({ phase, durationMs: run.durationMs ?? null });
      }
      if (timeoutRuns.length) {
        const finding = {
          kind: 'control-timeout',
          source: sourceId,
          phase: timeoutRuns[0].phase,
          durationMs: timeoutRuns[0].durationMs,
          runsTimedOut: timeoutRuns.length,
          note: '0.5.0 exceeded the per-call time budget on 100k; listed separately from candidate hard gate',
        };
        separateFindings.push(finding);
        notes.push(`control ${sourceId} timed out (${timeoutRuns.length} run(s), first ${finding.phase} ${finding.durationMs}ms); listed separately`);
      }
    }
    for (const violation of source.correctness.measuredViolations) {
      if (timeoutRuns.some(run => violation.startsWith(run.phase + ":"))) continue;
      gateViolations.push(`${sourceId}:${violation}`);
    }
    for (const violation of source.correctness.warmupViolations) {
      if (timeoutRuns.some(run => run.phase === 'warmup')) continue;
      gateViolations.push(`${sourceId}:${violation}`);
    }
  };
  gateControlCorrectness('forge-new', newf);
  for (const sourceId of ['forge-0.5.0', 'rg-direct', 'native-pi']) {
    gateControlCorrectness(sourceId, sources[sourceId]);
  }

  // 500 / 10k complete queries must carry valid same-condition controls.
  if (completeControlThreshold) {
    if (!base) gateViolations.push('MISSING_CONTROL:forge-0.5.0');
    if (!rg) gateViolations.push('MISSING_CONTROL:rg-direct');
    for (const [sourceId, source] of [['forge-0.5.0', base], ['rg-direct', rg]]) {
      if (!source) continue;
      const runs = [['warmup', source.warmup ? [source.warmup] : []], ['measured', source.measured]];
      for (const [phase, list] of runs) {
        for (const [index, run] of list.entries()) {
          if (!resultIsComplete(sourceId, run)) {
            gateViolations.push(`${sourceId}:${phase}${phase === 'measured' ? index + 1 : ''}:INCOMPLETE`);
          }
        }
      }
    }
  }

  // Formal bench enforces design rounds and warmup for every participating source.
  if (mode === 'bench') {
    const requiredSources = [['forge-new', newf]];
    if (completeControlThreshold) {
      requiredSources.push(['forge-0.5.0', base], ['rg-direct', rg]);
    } else {
      for (const sourceId of ['forge-0.5.0', 'rg-direct', 'native-pi']) {
        if (sources[sourceId]) requiredSources.push([sourceId, sources[sourceId]]);
      }
    }
    if ((queryDef.threshold === '100k-no-hit' || queryDef.threshold === 'replacement') && rg) {
      requiredSources.push(['rg-direct', rg]);
    }
    for (const [sourceId, source] of requiredSources) {
      if (!source) continue;
      if (source.measured.length !== expectedRounds) {
        gateViolations.push(`${sourceId}:ROUNDS:${source.measured.length}!=${expectedRounds}`);
      }
      if (!source.warmup) gateViolations.push(`${sourceId}:MISSING_WARMUP`);
    }
  }

  // Existing per-call external search process contract is kept.
  if (newf.processStats.max != null && newf.processStats.max > 2) {
    gateViolations.push(`PROCESS_PER_CALL_MAX:${newf.processStats.max}>2`);
  }
  // No egress from the isolated Pi loop.
  if (newf.session?.networkEvents?.length > 0) gateViolations.push(`NETWORK_EVENTS:${newf.session.networkEvents.length}`);
  const measured = newf.measured;
  const newMedian = newf.stats.medianMs;
  const newP95 = newf.stats.p95Ms;
  const rgMedian = rg?.stats?.medianMs ?? null;
  const baseMedian = base?.stats?.medianMs ?? null;

  if (queryDef.threshold === '179-ts') {
    if (newMedian == null || newMedian > 500) gateViolations.push(`MEDIAN_GT_500:${newMedian}`);
    if (newP95 == null || newP95 > 1000) gateViolations.push(`P95_GT_1000:${newP95}`);
  } else if (queryDef.threshold === '500-complete') {
    if (rgMedian == null) {
      gateViolations.push('ENVIRONMENT_RG_MISSING');
    } else if (newMedian != null) {
      const limit = Math.round((rgMedian + TARGET_RG_500_DELTA_MS) * 1000) / 1000;
      target.rgPlus150Ms = { limitMs: limit, met: newMedian <= limit, deltaMs: Math.round((newMedian - rgMedian) * 1000) / 1000 };
      if (!(newMedian <= limit)) gateViolations.push(`MEDIAN_GT_RG_PLUS_150:${newMedian}>${limit}`);
    }
  } else if (queryDef.threshold === '10k-complete') {
    if (newMedian == null) gateViolations.push('MISSING_MEDIAN');
    else {
      if (!(newMedian <= TARGET_10K_HARD_MS)) gateViolations.push(`MEDIAN_GT_10S:${newMedian}`);
      if (baseMedian == null) gateViolations.push('BASELINE_MEDIAN_MISSING');
      else if (!(newMedian <= baseMedian * 0.5)) gateViolations.push(`NOT_HALVED_VS_050:${newMedian}>${baseMedian * 0.5}`);
      if (rgMedian == null) gateViolations.push('ENVIRONMENT_RG_MISSING');
      else {
        const twoX = rgMedian * TARGET_10K_2X;
        const met = newMedian <= twoX;
        if (!met) gateViolations.push(`MEDIAN_GT_2X_RG:${newMedian}>${twoX}`);
        target['2xRg'] = {
          thresholdMs: twoX,
          met,
          gapMs: Math.round((newMedian - twoX) * 1000) / 1000,
          ratioToRg: ratio(newMedian, rgMedian),
          ratioTo050: ratio(newMedian, baseMedian),
        };
        if (!met) notes.push(`2x target not met; remaining gap ${Math.round((newMedian - twoX) * 1000) / 1000}ms (new=${newMedian}ms, 2xrg=${twoX}ms)`);
      }
    }
  } else if (queryDef.threshold === '100k-no-hit') {
    const expectedRuns = mode === 'bench' ? 3 : null;
    if (expectedRuns && measured.length !== expectedRuns) gateViolations.push(`RUN_COUNT:${measured.length}!=${expectedRuns}`);
    for (const [index, run] of measured.entries()) {
      if (run.errorCode) gateViolations.push(`round${index + 1}:${run.errorCode}`);
      if (!resultIsComplete('forge-new', run)) gateViolations.push(`round${index + 1}:INCOMPLETE`);
      if (!(run.durationMs < TARGET_100K_MS)) gateViolations.push(`round${index + 1}:DURATION_GE_30S:${run.durationMs}`);
    }
    if (rgMedian == null) gateViolations.push('ENVIRONMENT_RG_MISSING');
    else if (!(rgMedian < TARGET_100K_MS)) gateViolations.push(`ENVIRONMENT_RG_OVER_BUDGET:${rgMedian}`);
    if (baseMedian != null) target.baseline050MedianMs = baseMedian;
  } else if (queryDef.threshold === 'dense-10k') {
    for (const [index, run] of measured.entries()) {
      if (run.errorCode) gateViolations.push(`round${index + 1}:${run.errorCode}`);
      if (!(run.durationMs <= TARGET_DENSE_MS)) gateViolations.push(`round${index + 1}:DENSE_GT_2S:${run.durationMs}`);
      const reads = run.result?.native ? run.result.nativeSearchStarts : effectiveReads(run).readFiles;
      if (!Number.isFinite(reads) || !(reads <= TARGET_DENSE_READS)) gateViolations.push(`round${index + 1}:READS_OVER_100:${reads}`);
    }
  } else if (queryDef.threshold === 'find-10k') {
    for (const [index, run] of measured.entries()) {
      if (run.errorCode) gateViolations.push(`round${index + 1}:${run.errorCode}`);
      const list = run.result?.native ? run.result.visited : run.probe?.listedEntries;
      if (!(list < TARGET_FIND_ENUM)) gateViolations.push(`round${index + 1}:ENUM_GE_100:${list}`);
      const reads = effectiveReads(run).readFiles;
      if (!(reads === 0)) gateViolations.push(`round${index + 1}:FIND_BODY_READ:${reads}`);
    }
  } else if (queryDef.threshold === 'replacement') {
    if (queryDef.expected.defaultLimit < queryDef.expected.count) {
      notes.push(`default limit ${queryDef.expected.defaultLimit} would truncate ${queryDef.expected.count} matches; explicit limit=${queryDef.forgeArgs.limit}`);
    }
    for (const [index, run] of measured.entries()) {
      if (run.errorCode) gateViolations.push(`round${index + 1}:${run.errorCode}`);
      const outputBytes = run.result?.outputBytes ?? run.result?.textBytes;
      if (run.result?.isError) gateViolations.push(`round${index + 1}:TOOL_ERROR`);
      if (!(outputBytes < MAX_OUTPUT_BYTES)) gateViolations.push(`round${index + 1}:OUTPUT_BYTES_OVER_CAP:${outputBytes}`);
      if (!(queryDef.forgeArgs.limit > queryDef.expected.count)) gateViolations.push(`round${index + 1}:LIMIT_NOT_RAISED`);
    }
  }
  return {
    gateViolations: [...new Set(gateViolations)],
    notes,
    target,
    separateFindings,
    hardGatePass: gateViolations.length === 0,
  };
}

function summarizeQuery({ queryDef, sourceResults, mode }) {
  const sources = {};
  for (const [sourceId, data] of Object.entries(sourceResults)) {
    sources[sourceId] = summarizeSource({
      sourceId,
      queryDef,
      warmupRun: data.warmupRun,
      measuredRuns: data.measuredRuns,
      warmupViolations: data.warmupViolations,
      measuredViolations: data.measuredViolations,
      session: data.session,
    });
  }
  const newf = sources['forge-new'];
  const base = sources['forge-0.5.0'];
  const native = sources['native-pi'];
  const rg = sources['rg-direct'];
  const comparisons = {
    newVsRg: { medianRatio: ratio(newf?.stats.medianMs, rg?.stats.medianMs), medianDeltaMs: newf?.stats.medianMs != null && rg?.stats.medianMs != null ? Math.round((newf.stats.medianMs - rg.stats.medianMs) * 1000) / 1000 : null },
    newVs050: { medianRatio: ratio(newf?.stats.medianMs, base?.stats.medianMs), medianDeltaMs: newf?.stats.medianMs != null && base?.stats.medianMs != null ? Math.round((newf.stats.medianMs - base.stats.medianMs) * 1000) / 1000 : null, reductionPercent: newf?.stats.medianMs != null && base?.stats.medianMs ? Math.round((1 - newf.stats.medianMs / base.stats.medianMs) * 1000) / 10 : null },
    nativePiVsRg: { medianRatio: ratio(native?.stats.medianMs, rg?.stats.medianMs) },
  };
  const thresholds = evaluateThresholds({ queryDef, sources, mode });
  const separateControlTimeout = thresholds.separateFindings.some(item => item.kind === 'control-timeout' && item.source === 'forge-0.5.0');
  const allFirstFailures = [];
  for (const [sourceId, source] of Object.entries(sources)) {
    if (separateControlTimeout && sourceId === 'forge-0.5.0') continue;
    for (const [idx, violation] of source.correctness.measuredViolations.entries()) {
      allFirstFailures.push({ kind: 'correctness', source: sourceId, round: idx + 1, violation });
      break;
    }
  }
  for (const violation of thresholds.gateViolations) {
    const controlSource = ['forge-0.5.0', 'rg-direct', 'native-pi'].find(id => violation.startsWith(`${id}:`)) || 'forge-new';
    allFirstFailures.push({ kind: 'hard-gate', source: controlSource, violation });
  }
  const crossEngineFirstFailures = [];
  for (const sourceId of ['forge-0.5.0', 'native-pi', 'rg-direct']) {
    const source = sources[sourceId];
    if (source?.correctness?.measuredViolations?.length) {
      crossEngineFirstFailures.push({ source: sourceId, first: source.correctness.measuredViolations[0] });
    }
  }
  return {
    query: {
      id: queryDef.id,
      description: queryDef.description,
      toolName: queryDef.toolName,
      kind: queryDef.kind,
      forgeArgs: queryDef.forgeArgs,
      nativeArgs: queryDef.nativeArgs,
      directTool: queryDef.directTool,
      limitRaised: queryDef.limitRaised ?? null,
      expected: queryDef.expected
        ? {
          matchCount: queryDef.expected.matchCount,
          count: queryDef.expected.count,
          pathCount: queryDef.expected.pathCount,
          entryDigest: queryDef.expected.entryDigest,
          pathDigest: queryDef.expected.pathDigest,
          defaultLimit: queryDef.expected.defaultLimit,
        }
        : null,
    },
    sources,
    comparisons,
    thresholds: {
      hardGatePass: thresholds.hardGatePass,
      violations: thresholds.gateViolations,
      target: thresholds.target,
      notes: thresholds.notes,
    },
    separateFindings: thresholds.separateFindings,
    acceptance: {
      pass: thresholds.hardGatePass,
      targetMet: Object.values(thresholds.target).every(item => item?.met !== false),
      notes: thresholds.notes,
    },
    firstFailure: firstOf(allFirstFailures),
    crossEngineFirstFailures,
  };
}

// ---------------------------------------------------------------------------
// Benchmark runner (smoke/bench)
// ---------------------------------------------------------------------------
function defaultSources() {
  return ['forge-0.5.0', 'native-pi', 'forge-new', 'rg-direct'];
}

function makeCellRoot(mode, sampleId, queryId, sourceId) {
  const base = samplePaths().runs;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return path.join(base, `${mode}-${sampleId}`, `${queryId}-${sourceId}-${stamp}`);
}

async function runQuery({ mode, sample, queryDef, sourcesRequested, options }) {
  const designRounds = queryDef.defaultRuns ?? 10;
  const runsExplicit = options.runs !== undefined;
  if (mode === 'bench') {
    if (options.runs !== undefined && Math.max(1, asInt(options.runs, 1)) !== designRounds) {
      throw new Error(`formal bench requires ${designRounds} measured rounds for ${queryDef.sampleId}:${queryDef.id}; --runs=${options.runs} rejected`);
    }
    if (options.warmup !== undefined && Math.max(0, asInt(options.warmup, 1)) !== 1) {
      throw new Error(`formal bench requires exactly 1 warmup round for ${queryDef.sampleId}:${queryDef.id}; --warmup=${options.warmup} rejected`);
    }
  }
  const measuredCount = mode === 'bench'
    ? designRounds
    : (runsExplicit ? Math.max(1, asInt(options.runs, 1)) : (mode === 'smoke' ? 1 : designRounds));
  const warmupCount = mode === 'bench'
    ? 1
    : (options.warmup !== undefined ? Math.max(0, asInt(options.warmup, 1)) : 1);
  const totalRounds = warmupCount + measuredCount;
  const timeoutDefault = asInt(options['timeout-ms'], queryDef.sampleId === 'tree-100000' ? 150_000 : 90_000);
  const newExtension = options.extension && options.extension !== true
    ? path.resolve(String(options.extension))
    : newDistExtension;
  if (!existsSync(newExtension) && sourcesRequested.includes('forge-new')) {
    throw new Error(`new forge extension not found: ${newExtension}`);
  }
  if (!existsSync(installed050Extension) && sourcesRequested.includes('forge-0.5.0')) {
    throw new Error(`installed 0.5.0 extension not found: ${installed050Extension}`);
  }
  const activeSources = sourcesRequested.filter(sourceId => {
    if (sourceId === 'rg-direct') return Boolean(queryDef.directTool);
    return ['forge-0.5.0', 'forge-0.6.0', 'native-pi', 'forge-new'].includes(sourceId);
  });
  const sourceResults = {};
  for (const sourceId of activeSources) {
    sourceResults[sourceId] = { warmupRun: null, measuredRuns: [], warmupViolations: [], measuredViolations: [], session: null };
  }
  const sessions = {};
  try { rmSync(path.join(sample.root, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
  try {
    for (const sourceId of activeSources) {
      if (sourceId === 'rg-direct') continue;
      const engine = sourceId === 'native-pi' ? 'native' : 'forge';
      const extensionPath = sourceId === 'forge-0.6.0' ? process.env.PI_FORGE_060_EXTENSION : sourceId === 'forge-0.5.0' ? installed050Extension : sourceId === 'forge-new' ? newExtension : null;
      if (sourceId === 'forge-0.6.0' && (!extensionPath || safeReadJson(path.resolve(path.dirname(extensionPath), '..', 'package.json'))?.version !== '0.6.0')) throw new Error('Expected PI_FORGE_060_EXTENSION from 0.6.0');
      const session = new PiBenchSession({
        engine,
        extensionPath,
        cwd: sample.root,
        watchRoots: [sample.root],
        cellRoot: makeCellRoot(mode, sample.id, queryDef.id, sourceId),
        toolName: queryDef.toolName,
        args: queryDef.argsForSource(sourceId),
        rounds: totalRounds,
        label: `${sourceId}:${queryDef.id}`,
        timeoutMsDefault: timeoutDefault,
        cleanupCwdPi: false,
        fastDisabled: asBool(options['fast-disabled']),
      });
      await session.start();
      sessions[sourceId] = session;
    }
    const runOne = async (sourceId, roundIndex) => {
      const startedAt = Date.now();
      try {
        if (sourceId === 'rg-direct') {
          const rgPath = resolveRgPath();
          return await runDirectRg({
            cwd: sample.root,
            toolName: queryDef.toolName,
            args: queryDef.argsForSource(sourceId),
            timeoutMs: timeoutDefault,
            label: `${sourceId}:${queryDef.id}`,
            rgPath,
          });
        }
        const session = sessions[sourceId];
        if (!session) throw new Error(`session missing for ${sourceId}`);
        const run = await session.runRound(roundIndex, { timeoutMs: timeoutDefault });
        run.driverStartedAt = startedAt;
        return run;
      } catch (error) {
        const failed = failedRunFromError(error, sourceId, queryDef, roundIndex, queryDef.argsForSource(sourceId));
        failed.driverStartedAt = startedAt;
        failed.errorElapsedMs = Date.now() - startedAt;
        return failed;
      }
    };
    const validateSourceRun = (sourceId, run) => {
      const violations = run.errorCode ? [] : validateRun(queryDef, sourceId, run);
      if (run.errorCode) violations.push(run.errorCode);
      if (sourceId === 'forge-new' && !run.errorCode) {
        const observed = observedNativeArgs(run.probe.spawns);
        const argv = queryDef.toolName === 'find' ? observed.enumerate : observed.match;
        if (!argv || argv.at(-2) !== '--' || path.resolve(argv.at(-1)) !== path.resolve(sample.root)) violations.push('NATIVE_PATH_ARG_MISSING');
        if (queryDef.toolName === 'grep' && observed.enumerate) violations.push('NATIVE_PRE_SCAN');
        if (run.result.read !== 0 || effectiveReads(run).readFiles !== 0) violations.push('NATIVE_HOST_READ_NOT_ZERO');
        const fastDisabled = asBool(options['fast-disabled']);
        if (fastDisabled) {
          if (run.result?.fastPath !== 'fallback') violations.push(`FASTPATH_KILL_SWITCH_NOT_FALLBACK:${run.result?.fastPath}`);
        } else if (run.result?.native === true) {
          // Ordinary native path: fastPath metadata reports whether the
          // controlled read seam was needed for matched-target verification.
          if (run.result?.fastPath === 'fallback' && !run.result?.fastPathReason) {
            violations.push('FASTPATH_REASON_MISSING');
          }
        } else {
          violations.push(`NATIVE_NOT_USED:${run.result?.fallbackReason || run.result?.fastPathReason || 'native=missing'}`);
          if (!(queryDef.kind === 'partial-limit-5-grep' && queryDef.sampleId === '179-ts') && run.result?.fastPath !== 'active') {
            violations.push(`FASTPATH_NOT_ACTIVE:${run.result?.fastPathReason || run.result?.fastPath}`);
          }
        }
      }
      return violations;
    };
    // Warmup round(s), then measured rounds alternated in forward/reverse source order.
    for (let i = 0; i < warmupCount; i++) {
      const order = i % 2 === 0 ? activeSources : [...activeSources].reverse();
      for (const sourceId of order) {
        const run = await runOne(sourceId, i);
        const violations = validateSourceRun(sourceId, run);
        sourceResults[sourceId].warmupRun = run;
        sourceResults[sourceId].warmupViolations = violations;
      }
    }
    for (let i = 0; i < measuredCount; i++) {
      const roundIndex = warmupCount + i;
      const order = i % 2 === 0 ? activeSources : [...activeSources].reverse();
      for (const sourceId of order) {
        const run = await runOne(sourceId, roundIndex);
        const violations = validateSourceRun(sourceId, run);
        sourceResults[sourceId].measuredRuns.push(run);
        sourceResults[sourceId].measuredViolations.push(violations);
      }
    }
  } finally {
    for (const [sourceId, session] of Object.entries(sessions)) {
      try {
        sourceResults[sourceId].session = await session.stop();
      } catch (error) {
        sourceResults[sourceId].session = { label: sourceId, stopError: String(error?.message || error) };
      }
    }
    try { rmSync(path.join(sample.root, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
  }
  return summarizeQuery({ queryDef, sourceResults, mode });
}

function requireFormalBaseline(mode, sourcesRequested, baseline) {
  if (mode === 'bench' && sourcesRequested.includes('forge-0.5.0') && baseline?.ok !== true) {
    const problems = baseline?.problems?.join('; ') || 'missing or invalid baseline verification';
    throw new Error(`formal bench requires verified forge-0.5.0: ${problems}`);
  }
}

async function runBenchmarkStage(mode, options) {
  const onlySamples = csv(options.samples);
  const selectedSamples = onlySamples && onlySamples.length ? onlySamples : SAMPLE_IDS;
  for (const id of selectedSamples) {
    if (!SAMPLE_IDS.includes(id)) throw new Error(`unknown sample in --samples: ${id}`);
  }
  const engineFilter = csv(options.engines);
  const sourcesRequested = engineFilter && engineFilter.length ? engineFilter : defaultSources();
  if (mode === 'bench') {
    const required = new Set(['forge-new']);
    if (selectedSamples.includes('tree-500') || selectedSamples.includes('tree-10000')) {
      required.add('forge-0.5.0');
      required.add('rg-direct');
    }
    if (selectedSamples.includes('tree-100000')) required.add('rg-direct');
    const missingRequired = [...required].filter(id => !sourcesRequested.includes(id));
    if (missingRequired.length) {
      throw new Error(`formal bench requires same-condition controls: missing ${missingRequired.join(', ')} for samples ${selectedSamples.join(', ')}`);
    }
  }
  const wantedQueries = csv(options.queries);
  ensureDir(BENCH_ARCHIVE);
  ensureDir(SAMPLES_DIR);
  ensureDir(RESULTS_DIR);
  const baseline = verifyInstalled050({ freeze: false });
  requireFormalBaseline(mode, sourcesRequested, baseline);
  const environment = environmentInfo(options.extension && options.extension !== true ? path.resolve(String(options.extension)) : newDistExtension);
  writeJson(path.join(BENCH_ARCHIVE, 'environment.json'), {
    schema: 'pi-forge-native-project-bench/environment@1',
    generatedAt: new Date().toISOString(),
    ...environment,
  });
  writeJson(path.join(BENCH_ARCHIVE, 'baseline-0.5.0.json'), baseline);
  const loadedSamples = {};
  for (const id of selectedSamples) loadedSamples[id] = loadSample(id);
  const result = {
    schema: 'pi-forge-native-project-bench/result@1',
    generatedAt: new Date().toISOString(),
    mode,
    options: {
      samples: selectedSamples,
      queries: wantedQueries,
      engines: sourcesRequested,
      runs: options.runs !== undefined ? asInt(options.runs, null) : null,
      warmup: options.warmup !== undefined ? asInt(options.warmup, null) : (mode === 'smoke' ? 1 : 1),
      extension: options.extension && options.extension !== true ? path.resolve(String(options.extension)) : newDistExtension,
      baselineExtension: installed050Extension,
      timeoutMs: options['timeout-ms'] ? asInt(options['timeout-ms'], null) : null,
      gate: asBool(options.gate),
      fastDisabled: asBool(options['fast-disabled']),
    },
    environment: {
      platform: environment.platform,
      osRelease: environment.osRelease,
      hostname: environment.hostname,
      cpuModel: environment.cpuModel,
      cpuCount: environment.cpuCount,
      totalMemBytes: environment.totalMemBytes,
      nodeVersion: environment.nodeVersion,
      pi: environment.pi,
      packageVersion: environment.packageVersion,
      candidateDistSha256: environment.distManifest.aggregateSha256,
      baseline060DistSha256: sourcesRequested.includes('forge-0.6.0') && process.env.PI_FORGE_060_EXTENSION ? distManifest(path.dirname(process.env.PI_FORGE_060_EXTENSION)).aggregateSha256 : null,
      releaseGitHead: environment.releaseGitHead,
      rg: environment.rg,
      fd: environment.fd,
      tempBase: environment.tempBase,
      prerequisiteChanges: environment.prerequisiteChanges,
    },
    baseline: baseline,
    methodology: {
      timing: 'Isolated Pi deterministic provider (zero real tokens); primary timing is RPC tool_execution_end.durationMs (tool entry to return, including authorization/read/match/cleanup); observerDurationMs is recorded as cross-check. Direct rg timing is spawn-to-exit with full stdout consumed and excludes Pi startup.',
      warmup: 'Formal bench enforces exactly 1 warmup round; smoke defaults to 1 unless --warmup overrides.',
      rounds: 'Alternating engine order each measured round (forward/reverse rotation); formal bench enforces the design round count (10 measured rounds, 3 for 100k) and rejects --runs overrides that shorten/change it; nearest-rank P95 = ceil(0.95*n); cold/warm separated by recording warmup rounds separately.',
      perRound: 'Every measured round records correctness, match/path/entry digests, completeness, duration, external search process spawns, file reads/opens, directory enumeration, manual confirm waits and stderr/exit.',
      isolation: 'Each Pi process uses an isolated HOME/agent/session dir, --offline, loopback deterministic scripted provider, offline network guard and preload process/file-access probe.',
      probeThreads: 'The bench preload probe instruments the Pi main thread into probe.jsonl (buffered), including fs sync openSync/readSync/closeSync and async APIs plus diagnostics_channel pi-forge:win-read events. worker_threads inherit NODE_OPTIONS --require; workers never write the shared main log, instead accumulating fs sync/async and win-read counters in memory and emitting one compact delta summary to separate probe.jsonl.worker-<threadId>.jsonl files at each task postMessage boundary. The harness tails those files per round and combines them with Forge metadata fastPathStats.readFiles/readBytes; mixed main+worker reads are flagged.',
      fastPathSwitch: 'PI_FORGE_SEARCH_FAST is left unset (fast path default-enabled) unless --fast-disabled is passed, which sets the documented PI_FORGE_SEARCH_FAST=0 kill switch. forge-new sources record result metadata native, fallbackReason, and fastPath/fastPathReason per round; ordinary searches should run the native rg path.',
      directRg: 'rg direct process mirrors the ordinary native contract on link-free fixtures: --hidden, ignore discovery flags (--no-require-git/--no-ignore-exclude), no fixed 8 MiB size cap, and the .git exclusion glob (find adds --no-ignore and uses the same --files glob); timing is startup-to-exit with full stdout consumed and excludes Pi startup. Child rg process file reads are not preload-instrumented.',
      thresholds: {
        '179-ts': 'median <= 500ms, nearest-rank P95 <= 1000ms, external search processes <= 2 per call',
        '500-complete': `median <= rg median + ${TARGET_RG_500_DELTA_MS}ms; 0.5.0 and direct rg correctness/completeness are hard-gated`,
        '10k-complete': `hard gate per no-hit and sparse-complete query: median <= min(${TARGET_10K_HARD_MS}ms, 0.5 * verified 0.5.0 median, ${TARGET_10K_2X} * direct rg median); candidate and both controls must be complete and correct`,
        '100k-no-hit': `warmup + 3 measured rounds complete and < ${TARGET_100K_MS}ms; environment rg itself < ${TARGET_100K_MS}ms; 0.5.0 self-timeout is listed separately in controlFindings/notes without masking candidate gate`,
        'dense-10k': `limit 5 <= ${TARGET_DENSE_MS}ms and candidate body reads <= ${TARGET_DENSE_READS}`,
        'find-10k': `limit 5 body reads = 0 and enumerated entries < ${TARGET_FIND_ENUM}`,
        replacement: `exact known hits with explicit limit raised and output bytes < ${MAX_OUTPUT_BYTES}`,
        findComplete: 'exact path set with zero body reads; native control included',
      },
    },
    results: {},
    summary: {
      hardGates: {},
      firstFailures: [],
      anomalies: [],
    },
  };
  const globalFirstFailures = [];
  const anomalies = [];
  const controlFindings = [];
  for (const sampleId of selectedSamples) {
    const sample = loadedSamples[sampleId];
    const queries = buildQueryDefs(sample);
    const filtered = wantedQueries && wantedQueries.length
      ? queries.filter(q => wantedQueries.includes(q.id) || wantedQueries.includes(`${sampleId}:${q.id}`))
      : queries;
    if (!filtered.length) continue;
    result.results[sampleId] = {
      sample: {
        id: sampleId,
        kind: sample.kind,
        root: sample.root,
        manifestPath: sample.manifestPath,
        fileCount: sample.manifest.fileCount,
        directoryCount: sample.manifest.directoryCount ?? sample.manifest.directoryCount,
        totalBaseBytes: sample.manifest.totalBaseBytes,
        treeDigest: sample.manifest.treeDigest ?? null,
        aggregateSha256: sample.manifest.aggregateSha256 ?? null,
        known: sample.manifest.known,
      },
      queries: {},
    };
    for (const queryDef of filtered) {
      const querySummary = await runQuery({
        mode,
        sample,
        queryDef,
        sourcesRequested,
        options,
      });
      result.results[sampleId].queries[queryDef.id] = querySummary;
      result.summary.hardGates[`${sampleId}:${queryDef.id}`] = {
        pass: querySummary.thresholds.hardGatePass,
        violations: querySummary.thresholds.violations,
        target: querySummary.thresholds.target,
        notes: querySummary.thresholds.notes,
      };
      if (querySummary.firstFailure) globalFirstFailures.push({ sample: sampleId, query: queryDef.id, ...querySummary.firstFailure });
      for (const finding of querySummary.separateFindings || []) {
        const item = { sample: sampleId, query: queryDef.id, ...finding };
        controlFindings.push(item);
        anomalies.push({ sample: sampleId, query: queryDef.id, source: finding.source, kind: finding.kind, first: finding.note });
      }
      for (const item of querySummary.crossEngineFirstFailures) {
        anomalies.push({ sample: sampleId, query: queryDef.id, source: item.source, first: item.first });
      }
      for (const [sourceId, source] of Object.entries(querySummary.sources)) {
        if (source.session?.stderr && /SPAWN_ERROR|INVALID_RPC_LINE|extension_error|Error:/i.test(source.session.stderr)) {
          anomalies.push({ sample: sampleId, query: queryDef.id, source: sourceId, kind: 'pi-stderr', first: source.session.stderr.split(/\r?\n/).find(line => /Error|error/.test(line))?.slice(0, 300) || source.session.stderr.slice(0, 300) });
        }
        if (source.session?.networkEvents?.length) {
          anomalies.push({ sample: sampleId, query: queryDef.id, source: sourceId, kind: 'network-events', count: source.session.networkEvents.length });
        }
      }
    }
  }
  result.summary.firstFailures = globalFirstFailures.slice(0, 100);
  result.summary.controlFindings = controlFindings.slice(0, 100);
  result.summary.anomalies = anomalies.slice(0, 100);
  result.summary.acceptance = {
    pass: Object.values(result.summary.hardGates).every(gate => gate.pass) && anomalies.filter(item => item.kind === 'network-events').length === 0,
    hardGateCount: Object.keys(result.summary.hardGates).length,
    failedHardGates: Object.entries(result.summary.hardGates).filter(([, gate]) => !gate.pass).map(([key, gate]) => ({ key, violations: gate.violations })),
    targets: Object.fromEntries(Object.entries(result.summary.hardGates).filter(([, gate]) => gate.target && Object.keys(gate.target).length).map(([key, gate]) => [key, gate.target])),
    notes: 'Hard gate covers candidate and control correctness (0.5.0 / direct rg / native when present); 10k complete queries each hard-gate the unrounded median against 2x direct rg and report the gap; 100k 0.5.0 self-timeout is listed separately in controlFindings/notes.',
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputPath = options.out && options.out !== true
    ? path.resolve(String(options.out))
    : path.join(RESULTS_DIR, mode === 'smoke' ? 'smoke.json' : `bench-${stamp}.json`);
  result.resultPath = outputPath;
  writeJson(outputPath, result);
  const compactConsole = {
    schema: 'pi-forge-native-project-bench/summary@1',
    mode,
    generatedAt: result.generatedAt,
    samples: Object.fromEntries(Object.entries(result.results).map(([sampleId, sampleData]) => [sampleId, {
      root: sampleData.sample.root,
      manifestPath: sampleData.sample.manifestPath,
      queries: Object.fromEntries(Object.entries(sampleData.queries).map(([queryId, q]) => [queryId, {
          sources: Object.fromEntries(Object.entries(q.sources).map(([sourceId, source]) => [sourceId, {
          n: source.stats.count,
          medianMs: source.stats.medianMs,
          p95Ms: source.stats.p95Ms,
          minMs: source.stats.minMs,
          maxMs: source.stats.maxMs,
          processMax: source.processStats.max,
          bodyReadMax: source.readStats.maxCandidateBodyRead,
          workerReadMax: source.fastPath.workerReadStats.maxReadFiles,
          workerProbeReadMax: source.readStats.maxWorkerProbeRead,
          winReadFilesMax: source.readStats.maxWinReadFiles,
          winReadBytesMax: source.readStats.maxWinReadBytes,
          fastPathStates: source.fastPath.states,
          fastPathReasons: source.fastPath.reasons,
          nativeStates: source.native.states,
          nativeFallbackReasons: source.native.fallbackReasons,
          probeScopes: source.fastPath.probeScope,
          listedMax: source.listStats.maxListedEntries,
          correctnessPass: source.correctness.pass,
          correctnessViolations: source.correctness.measuredViolations.slice(0, 4),
          warmupMs: source.warmup?.durationMs ?? null,
        }])),
        comparisons: q.comparisons,
        hardGate: q.thresholds,
        separateFindings: q.separateFindings,
        acceptance: q.acceptance,
        firstFailure: q.firstFailure,
      }])),
    }])),
    summary: {
      pass: result.summary.acceptance.pass,
      failedHardGates: result.summary.acceptance.failedHardGates,
      targets: result.summary.acceptance.targets,
      firstFailures: result.summary.firstFailures.slice(0, 20),
      controlFindings: (result.summary.controlFindings || []).slice(0, 20),
      anomalies: result.summary.anomalies.slice(0, 20),
    },
    resultPath: outputPath,
  };
  console.log(JSON.stringify(compactConsole, null, 2));
  if (!result.summary.acceptance.pass && asBool(options.gate)) process.exitCode = 1;
  return result;
}

// ---------------------------------------------------------------------------
// Selftest and CLI
// ---------------------------------------------------------------------------
function stageSelftest() {
  const checks = [];
  const check = (name, condition, detail = undefined) => checks.push({ name, pass: Boolean(condition), detail });
  check('median', median([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]) === 55);
  check('p95-nearest-rank-10', nearestRankPercentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95) === 100);
  check('p95-nearest-rank-20', nearestRankPercentile(Array.from({ length: 20 }, (_, i) => i + 1), 95) === 19);
  const spec = { kind: 'normal', count: 500, sparseEvery: 20, denseEvery: 10 };
  check('normal-content-1024', normalSize(spec) === 1024);
  check('tokens-distinct', new Set([NO_HIT_TOKEN, SPARSE_TOKEN, DENSE_TOKEN, SUB427_TOKEN, SUB8643_TOKEN]).size === 5);
  // Parser semantics: leading spaces are content, one separator space is not.
  const nativeParsed = parseNativeGrepTextSample('tree/a.txt:12:  two leading spaces');
  check('native-parse-preserves-content-spaces', nativeParsed?.text === ' two leading spaces', nativeParsed);
  const rgParsed = parseDirectGrepTextSample('tree/a.txt:12:  two leading spaces');
  check('direct-rg-parse-preserves-content-spaces', rgParsed?.text === '  two leading spaces', rgParsed);
  const forgeParsed = parseForgeGrepTextSample('tree/a.txt:\n  Line 12: indented content');
  check('forge-parse-line-text', forgeParsed?.text === 'indented content' && forgeParsed?.line === 12, forgeParsed);
  // validateRun: content-level known answers.
  const fakeQuery = {
    sampleId: 'unit', sampleRoot: os.tmpdir(), toolName: 'grep', kind: 'complete-matches',
    forgeArgs: {}, expected: { matchCount: 1, count: 1, pathCount: 1, entryDigest: 'x', pathDigest: 'y', entryContentDigest: 'z' },
  };
  const digestOf = entries => sha256(sortEntries(entries).map(e => `${e.path}:${e.line}:${normalizeEntryText(e.text) ?? ''}`).join('\n'));
  const entryA = { path: 'a.txt', line: 1, text: 'hello' };
  const mismatch = validateRun({ ...fakeQuery, expected: { ...fakeQuery.expected, entryContentDigest: digestOf([entryA]) } }, 'forge-new', {
    isError: false,
    result: { entries: [{ path: 'a.txt', line: 1, text: 'HELLO' }], paths: ['a.txt'], matchCount: 1, outputBytes: 10 },
    probe: aggregateEmptyProbe(),
  });
  check('entry-text-mismatch-detected', mismatch.some(v => v.startsWith('ENTRY_TEXT_MISMATCH') || v === 'ENTRY_CONTENT_DIGEST_MISMATCH'), mismatch);
  const mismatchFile = validateRun({ ...fakeQuery, expected: { ...fakeQuery.expected, entryContentDigest: digestOf([entryA]) } }, 'forge-new', {
    isError: false,
    result: { entries: [{ path: 'zzz-missing.txt', line: 1, text: 'hello' }], paths: ['zzz-missing.txt'], matchCount: 1, outputBytes: 10 },
    probe: aggregateEmptyProbe(),
  });
  check('entry-file-missing-detected', mismatchFile.some(v => v.startsWith('ENTRY_FILE_MISSING')), mismatchFile);
  // effectiveReads: worker fastPathStats vs main-thread probe.
  const effectiveWorker = effectiveReads({ probe: { candidateBodyReadCount: null }, result: { fastPathStats: { readFiles: 500, readBytes: 512000 } } });
  check('effective-reads-worker', effectiveWorker.readFiles === 500 && effectiveWorker.workerThread === 500 && !effectiveWorker.mixed, effectiveWorker);
  const effectiveMixed = effectiveReads({ probe: { candidateBodyReadCount: 3 }, result: { fastPathStats: { readFiles: 500, readBytes: 512000 } } });
  check('effective-reads-mixed-flagged', effectiveMixed.readFiles === 500 && effectiveMixed.mixed, effectiveMixed);
  const effectiveProbeWorker = effectiveReads({ probe: { candidateBodyReadCount: 0, workerProbe: { summaries: 1, candidateBodyReadCount: 4, bytesRead: 4096 } }, result: {} });
  check('effective-reads-worker-probe-fallback', effectiveProbeWorker.readFiles === 4 && effectiveProbeWorker.workerProbe === 4 && effectiveProbeWorker.bytesRead === 4096, effectiveProbeWorker);
  const mainOnly = effectiveReads({ probe: { candidateBodyReadCount: 179, bytesRead: 2574174,
    workerProbe: { summaries: 1, candidateBodyReadCount: 0, bytesRead: 0 } } });
  check('idle-worker-main-bytes', mainOnly.bytesRead === 2574174 && !mainOnly.mixed, mainOnly);
  const workerAgg = aggregateProbe([
    { kind: 'win-read', type: 'read-end', path: 'C:/sample/a.txt', bytes: 300, ok: true },
    { kind: 'worker-summary', openOps: 1, readOps: 2, bytesRead: 512, readFiles: 2, candidateBodyReadCount: 2, readFileSample: ['C:/sample/a.txt', 'C:/sample/b.txt'], listOps: 1, listedEntries: 5, spawnCount: 0, winRead: { openStart: 1, openEnd: 1, readStart: 1, readEnd: 1, close: 1, bytes: 256, files: 1, okFalse: 0 } },
  ]);
  check('worker-probe-aggregate', workerAgg.workerProbe.readOps === 2 && workerAgg.workerProbe.candidateBodyReadCount === 2 && workerAgg.workerProbe.winRead.bytes === 256 && workerAgg.winRead.readEnd === 2 && workerAgg.winRead.bytes === 556, { winRead: workerAgg.winRead, workerProbe: workerAgg.workerProbe });
  // Scan accounting: a complete 500-file scan with wrong readFiles fails.
  const scanShort = validateRun({
    sampleId: 'unit', sampleRoot: os.tmpdir(), toolName: 'grep', kind: 'complete-no-hit', forgeArgs: {},
    expected: { matchCount: 0, entries: [], scanFilesExpected: 500, scanBytesExpected: 512000 },
  }, 'forge-new', {
    isError: false,
    result: { entries: [], paths: [], matchCount: 0, text: 'completed: scope exhausted. No matches found', complete: true, truncated: false, fastPath: 'active', fastPathReason: null, fastPathStats: { readFiles: 499, readBytes: 511000 } },
    probe: aggregateEmptyProbe(),
  });
  check('scan-read-count-enforced', scanShort.some(v => v.startsWith('SCAN_READ_FILES')), scanShort);
  const nativeScan = validateRun({
    sampleId: 'unit', sampleRoot: os.tmpdir(), toolName: 'grep', kind: 'complete-no-hit', forgeArgs: {},
    expected: { matchCount: 0, entries: [], scanFilesExpected: 500, scanBytesExpected: 512000 },
  }, 'forge-new', {
    isError: false,
    result: { entries: [], paths: [], matchCount: 0, text: 'completed: scope exhausted. No matches found', complete: true, truncated: false, native: true, fastPath: 'fallback', fastPathReason: 'no-work', fastPathStats: { readFiles: 0, readBytes: 0 } },
    probe: { candidateBodyReadCount: 0 },
  });
  check('native-scan-skips-host-read-count', nativeScan.length === 0, nativeScan);
  const nativeHostRead = validateRun({
    sampleId: 'unit', sampleRoot: os.tmpdir(), toolName: 'grep', kind: 'complete-no-hit', forgeArgs: {},
    expected: { matchCount: 0, entries: [], scanFilesExpected: 500, scanBytesExpected: 512000 },
  }, 'forge-new', {
    isError: false,
    result: { entries: [], paths: [], matchCount: 0, text: 'completed: scope exhausted. No matches found', complete: true, truncated: false, native: true, fastPath: 'fallback', fastPathReason: 'small-tree', fastPathStats: { readFiles: 0, readBytes: 0 } },
    probe: { candidateBodyReadCount: 3 },
  });
  check('native-host-body-read-flagged', nativeHostRead.some(v => v.startsWith('NATIVE_HOST_BODY_READ')), nativeHostRead);
  const scanOk = validateRun({
    sampleId: 'unit', sampleRoot: os.tmpdir(), toolName: 'grep', kind: 'complete-no-hit', forgeArgs: {},
    expected: { matchCount: 0, entries: [], scanFilesExpected: 500, scanBytesExpected: 512000 },
  }, 'forge-new', {
    isError: false,
    result: { entries: [], paths: [], matchCount: 0, text: 'completed: scope exhausted. No matches found', complete: true, truncated: false, fastPath: 'active', fastPathReason: null, fastPathStats: { readFiles: 500, readBytes: 512000 } },
    probe: aggregateEmptyProbe(),
  });
  check('scan-read-count-ok', scanOk.length === 0, scanOk);
  const missingFastPath = validateRun({
    sampleId: 'unit', sampleRoot: os.tmpdir(), toolName: 'grep', kind: 'complete-no-hit', forgeArgs: {},
    expected: { matchCount: 0, entries: [], scanFilesExpected: 1, scanBytesExpected: 1 },
  }, 'forge-new', {
    isError: false,
    result: { entries: [], paths: [], matchCount: 0, text: 'completed: scope exhausted. No matches found', complete: true, truncated: false },
    probe: aggregateEmptyProbe(),
  });
  check('fastpath-metadata-required', missingFastPath.includes('FASTPATH_METADATA_INVALID:undefined') && missingFastPath.includes('FASTPATH_STATS_MISSING'), missingFastPath);
  // Direct rg scope flags mirror the ordinary native contract (follow:false
  // honored, no fixed 8 MiB skip, same ignore discovery flags).
  const rgGrepArgs = buildDirectRgArgs('grep', { pattern: 'tok', path: '.', literal: true, glob: '*.txt', follow: false });
  check('direct-rg-grep-flags', rgGrepArgs.includes('--hidden') && !rgGrepArgs.includes('--follow') && !rgGrepArgs.includes('--max-filesize') && rgGrepArgs.includes('--no-require-git') && rgGrepArgs.includes('--no-ignore-exclude'), rgGrepArgs);
  check('direct-rg-git-exclusion', rgGrepArgs.includes('--glob=!**/.git/**'), rgGrepArgs);
  const rgGrepFollow = buildDirectRgArgs('grep', { pattern: 'tok', path: '.' });
  check('direct-rg-default-follow', rgGrepFollow.includes('--follow'), rgGrepFollow);
  const rgFindArgs = buildDirectRgArgs('find', { pattern: '*.txt', path: '.' });
  check('direct-rg-find-no-ignore', rgFindArgs.includes('--no-ignore'), rgFindArgs);
  // 1.1 baseline probe: fixed version/argv/ignore names and path:size digest,
  // with optional 0.5.0 baseline summary; never reads file body bytes.
  const probeRoot = mkdtempSync(path.join(os.tmpdir(), 'pi-forge-probe-selftest-'));
  const baselineDir = mkdtempSync(path.join(os.tmpdir(), 'pi-forge-probe-baseline-'));
  try {
    writeFileSync(path.join(probeRoot, '.gitignore'), 'ignored.txt\n');
    mkdirSync(path.join(probeRoot, 'sub'));
    writeFileSync(path.join(probeRoot, 'a.txt'), 'alpha\n');
    writeFileSync(path.join(probeRoot, 'sub', 'b.txt'), 'beta\n');
    const baselinePath = path.join(baselineDir, 'baseline.json');
    writeFileSync(baselinePath, JSON.stringify({ ok: true, packageVersion: '0.5.0', fileCount: 384, aggregateSha256: 'abc123' }));
    const probe = nativeBaselineProbe({ root: probeRoot, baselineJsonPath: baselinePath });
    const expectedDigest = createHash('sha256').update([
      `.gitignore:${statSync(path.join(probeRoot, '.gitignore')).size}`,
      `a.txt:${statSync(path.join(probeRoot, 'a.txt')).size}`,
      `sub/b.txt:${statSync(path.join(probeRoot, 'sub', 'b.txt')).size}`,
    ].join('\n')).digest('hex');
    check('baseline-probe-fixed-metadata', probe.schema === 'pi-forge-native-project-bench/baseline-probe@1'
      && typeof probe.rgVersion === 'string' && probe.rgVersion.startsWith('ripgrep ')
      && probe.argv.enumerate === null && probe.argv.match === null
      && Array.isArray(probe.ignoreSources) && probe.ignoreSources.includes('.gitignore')
      && probe.fileCount === 3 && probe.setDigest === expectedDigest
      && probe.baseline050?.version === '0.5.0' && probe.baseline050?.aggregateSha256 === 'abc123', probe);
    const noBaseline = nativeBaselineProbe({ root: probeRoot, baselineJsonPath: path.join(baselineDir, 'missing.json') });
    check('baseline-probe-missing-baseline-null', noBaseline.baseline050 === null, noBaseline.baseline050);
  } finally {
    rmSync(probeRoot, { recursive: true, force: true, maxRetries: 5 });
    rmSync(baselineDir, { recursive: true, force: true, maxRetries: 5 });
  }
  // Threshold gates: controls are gated, 100k 0.5.0 timeout is separate, and
  // formal bench requires design rounds + warmup.
  const fakeRun = (overrides = {}) => ({
    isError: false, errorCode: null, durationMs: 100,
    result: {
      isError: false, complete: true, truncated: false, status: 'complete',
      text: 'completed: scope exhausted. No matches found', rawDetails: { complete: true, truncated: false }, outputBytes: 10,
    },
    probe: { candidateBodyReadCount: 0 },
    ...overrides,
  });
  const fakeThresholdSource = (overrides = {}) => ({
    stats: { medianMs: 100, p95Ms: 110, count: 1 },
    correctness: { pass: true, measuredViolations: [], warmupViolations: [] },
    processStats: { max: 1 }, session: { networkEvents: [] },
    measured: [fakeRun()], warmup: fakeRun(),
    ...overrides,
  });
  // Predicate fixtures only: no installed baseline or benchmark timings are used.
  for (const [name, baseline, expected] of [
    ['verified', { ok: true }, ''],
    ['missing', undefined, 'missing or invalid baseline verification'],
    ['invalid', { ok: false, problems: ['packageVersion:0.6.0', 'fileCount:2!=3'] }, 'packageVersion:0.6.0; fileCount:2!=3'],
  ]) {
    let message = '';
    try { requireFormalBaseline('bench', ['forge-0.5.0'], baseline); }
    catch (error) { message = error.message; }
    check(`formal-baseline-${name}`, expected ? message.endsWith(expected) : message === '', message);
  }
  const queries10k = buildQueryDefs({ id: 'tree-10000', manifest: { known: { sparse: {}, dense: {} } } });
  const timedSource = medianMs => fakeThresholdSource({
    stats: { medianMs, count: 10 },
    measured: Array.from({ length: 10 }, () => fakeRun({ durationMs: medianMs })),
  });
  for (const id of ['grep-no-hit', 'grep-sparse-complete']) {
    const queryDef = queries10k.find(query => query.id === id);
    // Rounding 200.0008ms to 200.001ms would incorrectly admit the second case.
    const rgMs = 100.0004;
    const evaluate = candidateMs => evaluateThresholds({
      queryDef, mode: 'bench',
      sources: { 'forge-new': timedSource(candidateMs), 'forge-0.5.0': timedSource(1000), 'rg-direct': timedSource(rgMs) },
    });
    const exact = evaluate(2 * rgMs);
    check(`10k-${id}-exact-2x`, exact.hardGatePass && exact.target['2xRg']?.met, exact.gateViolations);
    const over = evaluate(2 * rgMs + 0.0001);
    check(`10k-${id}-over-2x`, !over.hardGatePass && over.gateViolations.length === 1
      && over.gateViolations[0].startsWith('MEDIAN_GT_2X_RG:'), over.gateViolations);
  }
  const missingControls = evaluateThresholds({
    queryDef: { threshold: '500-complete', sampleId: 'tree-500', defaultRuns: 10 },
    sources: { 'forge-new': fakeThresholdSource() },
    mode: 'smoke',
  });
  check('threshold-missing-controls-gate', missingControls.gateViolations.includes('MISSING_CONTROL:forge-0.5.0') && missingControls.gateViolations.includes('MISSING_CONTROL:rg-direct'), missingControls.gateViolations);
  const badControls = evaluateThresholds({
    queryDef: { threshold: '500-complete', sampleId: 'tree-500', defaultRuns: 10 },
    sources: {
      'forge-new': fakeThresholdSource(),
      'forge-0.5.0': fakeThresholdSource({ correctness: { pass: false, measuredViolations: ['round1:ENTRY_DIGEST_MISMATCH'], warmupViolations: [] } }),
      'rg-direct': fakeThresholdSource({ correctness: { pass: false, measuredViolations: ['round1:PATH_DIGEST_MISMATCH'], warmupViolations: [] } }),
    },
    mode: 'smoke',
  });
  check('threshold-control-correctness-gated', badControls.gateViolations.includes('forge-0.5.0:round1:ENTRY_DIGEST_MISMATCH') && badControls.gateViolations.includes('rg-direct:round1:PATH_DIGEST_MISMATCH'), badControls.gateViolations);
  const baselineTimeout = evaluateThresholds({
    queryDef: { threshold: '100k-no-hit', sampleId: 'tree-100000', defaultRuns: 3 },
    sources: {
      'forge-new': fakeThresholdSource({ measured: [fakeRun(), fakeRun(), fakeRun()] }),
      'forge-0.5.0': fakeThresholdSource({
        measured: [fakeRun({ isError: true, durationMs: 30000, result: { isError: true, complete: false, text: 'timeout: Search timed out', outputBytes: 100 } })],
        warmup: fakeRun({ isError: true, durationMs: 30000, result: { isError: true, complete: false, text: 'timeout: Search timed out', outputBytes: 100 } }),
        correctness: { pass: false, measuredViolations: ['round1:TOOL_ERROR'], warmupViolations: ['warmup:TOOL_ERROR'] },
      }),
      'rg-direct': fakeThresholdSource(),
    },
    mode: 'smoke',
  });
  check('threshold-100k-baseline-timeout-separate', baselineTimeout.hardGatePass && baselineTimeout.separateFindings.some(item => item.kind === 'control-timeout' && item.source === 'forge-0.5.0') && !baselineTimeout.gateViolations.some(v => v.startsWith('forge-0.5.0:')), { violations: baselineTimeout.gateViolations, separateFindings: baselineTimeout.separateFindings });
  const mixedBaseline = evaluateThresholds({
    queryDef: { threshold: '100k-no-hit', sampleId: 'tree-100000', defaultRuns: 3 },
    sources: {
      'forge-new': fakeThresholdSource(),
      'forge-0.5.0': fakeThresholdSource({
        measured: [fakeRun({ errorCode: 'TIMEOUT' }), fakeRun()],
        correctness: { pass: false, measuredViolations: ['round1:TOOL_ERROR', 'round2:ENTRY_DIGEST_MISMATCH'], warmupViolations: [] },
      }),
      'rg-direct': fakeThresholdSource(),
    },
    mode: 'smoke',
  });
  check('timeout-does-not-hide-other-control-errors', !mixedBaseline.hardGatePass && mixedBaseline.gateViolations.includes('forge-0.5.0:round2:ENTRY_DIGEST_MISMATCH'), mixedBaseline.gateViolations);
  const benchRounds = evaluateThresholds({
    queryDef: { threshold: '500-complete', sampleId: 'tree-500', defaultRuns: 10 },
    sources: {
      'forge-new': fakeThresholdSource({ warmup: null }),
      'forge-0.5.0': fakeThresholdSource(),
      'rg-direct': fakeThresholdSource(),
    },
    mode: 'bench',
  });
  check('threshold-bench-enforces-rounds-warmup', benchRounds.gateViolations.includes('forge-new:ROUNDS:1!=10') && benchRounds.gateViolations.includes('forge-new:MISSING_WARMUP'), benchRounds.gateViolations);
  const failed = checks.filter(item => !item.pass);
  const out = {
    schema: 'pi-forge-native-project-bench/selftest@1',
    generatedAt: new Date().toISOString(),
    checks,
    acceptance: { pass: failed.length === 0, failures: failed.map(item => item.name) },
    samples: { ids: SAMPLE_IDS, seed: SEED, generator: GENERATOR, tsFileCount: TS_SNAPSHOT_FILE_COUNT },
    paths: samplePaths(),
  };
  writeJson(path.join(RESULTS_DIR, 'selftest.json'), out);
  console.log(JSON.stringify(out, null, 2));
  if (failed.length) process.exitCode = 1;
  return out;
}

function parseNativeGrepTextSample(line) {
  const match = /^(.+?):(\d+): (.*)$/.exec(line.replace(/\r$/, ''));
  return match ? { path: match[1], line: Number(match[2]), text: match[3] } : null;
}

function parseDirectGrepTextSample(line) {
  const match = /^(.+?):(\d+):(.*)$/.exec(line.replace(/\r$/, ''));
  return match ? { path: match[1], line: Number(match[2]), text: match[3] } : null;
}

function parseForgeGrepTextSample(text) {
  let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const m = /^\s+(Line|Context)\s+(\d+): (.*)$/.exec(raw);
    if (m && current && m[1] === 'Line') return { path: current, line: Number(m[2]), text: m[3] };
    const header = /^\s*(\S.*):\s*$/.exec(raw);
    if (header) current = header[1];
  }
  return null;
}

function normalSize(spec) {
  const head = `index=000000 ${SPARSE_TOKEN} ${DENSE_TOKEN}\n`;
  const fill = 1024 - Buffer.byteLength(head) - 1;
  return Buffer.byteLength(head + 'x'.repeat(fill) + '\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const stage = options.stage;
  if (options['new-extension'] && options['new-extension'] !== true) {
    process.env.PI_FORGE_NEW_EXTENSION = path.resolve(String(options['new-extension']));
  }
  if (stage === 'samples') return stageSamples(options);
  if (stage === 'environment') {
    ensureDir(BENCH_ARCHIVE);
    const file = writeJson(path.join(BENCH_ARCHIVE, 'environment.json'), {
      schema: 'pi-forge-native-project-bench/environment@1',
      generatedAt: new Date().toISOString(),
      ...environmentInfo(),
    });
    console.log(JSON.stringify({ stage: 'environment', out: file, pi: safeReadJson(file)?.pi, disk: safeReadJson(file)?.disk }, null, 2));
    return file;
  }
  if (stage === 'baseline') {
    ensureDir(BENCH_ARCHIVE);
    const baseline = verifyInstalled050({ freeze: asBool(options.freeze) });
    const out = {
      stage: 'baseline',
      generatedAt: new Date().toISOString(),
      baseline,
      environment: environmentInfo(),
    };
    const file = writeJson(path.join(RESULTS_DIR, 'baseline.json'), out);
    console.log(JSON.stringify({ ...out, out: file }, null, 2));
    if (!baseline.ok) process.exitCode = 1;
    return out;
  }
  if (stage === 'smoke') return runBenchmarkStage('smoke', options);
  if (stage === 'bench') return runBenchmarkStage('bench', options);
  if (stage === 'selftest') return stageSelftest();
  throw new Error(`unknown stage: ${stage}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch(error => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}

export {
  buildQueryDefs, validateRun, resultIsComplete, evaluateThresholds, environmentInfo, verifyInstalled050,
};
