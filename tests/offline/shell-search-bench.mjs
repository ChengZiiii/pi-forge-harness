// Repeatable performance/acceptance driver for bound-shell-and-accelerate-search.
// Stages can run independently:
//   node tests/offline/shell-search-bench.mjs snapshot
//   node tests/offline/shell-search-bench.mjs fixtures [--force]
//   node tests/offline/shell-search-bench.mjs small [--runs 10] [--warmup 1] [--gate]
//   node tests/offline/shell-search-bench.mjs permission [--gate]
//   node tests/offline/shell-search-bench.mjs large [--runs 3] [--gate]
//   node tests/offline/shell-search-bench.mjs stress [--mode normal|missing-rg|slow-disk]
//        [--concurrency 1] [--slow-ms 5] [--runs 1] [--gate]
//   node tests/offline/shell-search-bench.mjs selftest
//   node tests/offline/shell-search-bench.mjs all
// Large data, probe logs and snapshots live only in the OS temp directory.
// Result metadata is written under archive/2026-12-21-shell/bench/.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DENSE_TOKEN, EXTERNAL_ALLOW_TOKEN, EXTERNAL_DENY_TOKEN, NO_HIT_TOKEN, PERM_NEEDLE,
  ensureLargeFixture, ensurePermissionFixture, fixturePaths, tempBase, verifyLargeFixture, writeFixtureSummary,
} from './shell-search-bench-fixtures.mjs';
import {
  isUnder, nearestRankPercentile, readJsonl, repoRoot, resolveDistExtension, runPiToolScript, sha256, summarizeDurations,
} from './shell-search-bench-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const archiveDir = path.join(repoRoot, 'archive', '2026-12-21-shell', 'bench');
const resultsDir = path.join(archiveDir, 'results');
const fixtureSummaryDir = path.join(archiveDir, 'fixtures');
const snapshotManifestPath = path.join(archiveDir, '179-ts-snapshot.manifest.json');
const baselineManifestPath = path.join(archiveDir, 'baseline-dist-tools.manifest.json');
const baselineFullManifestPath = path.join(archiveDir, 'baseline-dist-full.manifest.json');

const SMALL_QUERIES = [
  {
    id: 'no-hit',
    description: 'literal missing token, *.ts, follow=false',
    forgeArgs: { pattern: NO_HIT_TOKEN, path: '.', glob: '*.ts', literal: true, follow: false },
    nativeArgs: { pattern: NO_HIT_TOKEN, path: '.', glob: '*.ts', literal: true },
  },
  {
    id: 'import-limit-5',
    description: 'literal import, *.ts, follow=false, limit 5',
    forgeArgs: { pattern: 'import', path: '.', glob: '*.ts', literal: true, follow: false, limit: 5 },
    nativeArgs: { pattern: 'import', path: '.', glob: '*.ts', literal: true, limit: 5 },
  },
];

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

function safeReadJson(file) {
  try { return readJson(file); } catch { return null; }
}

function commandVersion(command, args = ['--version']) {
  try {
    const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const firstLine = (result.stdout || result.stderr || '').split(/\r?\n/).find(Boolean) || '';
    return { command, status: result.status, version: firstLine.trim() };
  } catch (error) {
    return { command, error: error.message };
  }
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

function statfsInfo() {
  try {
    const stat = statSync(tempBase());
    return { tempBase: tempBase(), exists: true, isDirectory: stat.isDirectory() };
  } catch {
    return { tempBase: tempBase(), exists: false };
  }
}

function environmentInfo() {
  const pkg = safeReadJson(path.join(repoRoot, 'package.json')) || {};
  const pi = wherePath('pi.cmd') || path.join(process.env.USERPROFILE || '', '.pi', 'agent', 'bin', 'pi.cmd');
  const rgPath = wherePath('rg.exe');
  const fdPath = wherePath('fd.exe');
  const baseline = safeReadJson(baselineManifestPath);
  const baselineFull = safeReadJson(baselineFullManifestPath);
  const activeExtension = resolveDistExtension();
  return {
    platform: process.platform,
    osRelease: os.release(),
    arch: process.arch,
    hostname: os.hostname(),
    cpuModel: os.cpus()?.[0]?.model || null,
    cpuCount: os.cpus()?.length || null,
    totalMemBytes: os.totalmem(),
    nodeVersion: process.version,
    pi: { command: pi, ...commandVersion(pi, ['--version']) },
    packageVersion: pkg.version || null,
    distExtension: activeExtension,
    distExtensionSource: process.env.PI_FORGE_BENCH_EXTENSION ? 'PI_FORGE_BENCH_EXTENSION' : 'current-dist',
    rg: { path: rgPath, ...(rgPath ? commandVersion(rgPath, ['--version']) : {}) },
    fd: { path: fdPath, ...(fdPath ? commandVersion(fdPath, ['--version']) : {}) },
    tempFs: statfsInfo(),
    baselineDistTools: baseline ? {
      aggregateSha256: baseline.aggregateSha256,
      fileCount: baseline.fileCount,
      totalBytes: baseline.totalBytes,
      defaultCopyDir: baseline.defaultCopyDir,
    } : null,
    baselineDistFull: baselineFull ? {
      aggregateSha256: baselineFull.aggregateSha256,
      fileCount: baselineFull.fileCount,
      totalBytes: baselineFull.totalBytes,
      defaultExtensionPath: baselineFull.defaultCopyDir ? path.join(baselineFull.defaultCopyDir, 'index.js') : null,
    } : null,
  };
}

function seekVersion() {
  return {
    schema: 'pi-forge-shell-search-bench/result@1',
    generatedAt: new Date().toISOString(),
    environment: environmentInfo(),
  };
}

function verifyBaselineDistCopy() {
  const manifest = safeReadJson(baselineFullManifestPath);
  if (!manifest?.defaultCopyDir) return { ok: false, problems: ['baselineManifestMissing'] };
  const root = manifest.defaultCopyDir;
  const problems = [];
  for (const entry of manifest.files || []) {
    const abs = path.join(root, entry.path);
    if (!existsSync(abs)) { problems.push(`missing:${entry.path}`); continue; }
    const bytes = readFileSync(abs);
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) problems.push(`modified:${entry.path}`);
  }
  const extensionPath = path.join(root, 'index.js');
  if (!existsSync(extensionPath)) problems.push('missingIndex');
  return {
    ok: problems.length === 0,
    root,
    extensionPath,
    fileCount: manifest.fileCount,
    aggregateSha256: manifest.aggregateSha256,
    problems,
  };
}

function ensureBaselineNodeModules(copyDir) {
  // yaml/croner are resolved through a temp-only junction to the repo deps.
  const link = path.join(path.dirname(copyDir), 'node_modules');
  if (!existsSync(link)) {
    symlinkSync(path.join(repoRoot, 'node_modules'), link, 'junction');
  }
}

// ---------------------------------------------------------------------------
// Snapshot (fixed 179 TS manifest in an isolated temp snapshot)
// ---------------------------------------------------------------------------
export function snapshotPaths() {
  return {
    manifestPath: snapshotManifestPath,
    archiveManifest: safeReadJson(snapshotManifestPath),
  };
}

export function verifySnapshot({ rootOverride, restore = true } = {}) {
  const manifest = readJson(snapshotManifestPath);
  const root = path.resolve(rootOverride || process.env.PI_FORGE_BENCH_SNAPSHOT || manifest.defaultTempRoot || path.join(tempBase(), '179-ts-snapshot'));
  const problems = [];
  if (!manifest.files || manifest.files.length !== 179) problems.push(`manifestFileCount:${manifest.files?.length}`);
  const check = () => {
    const seen = [];
    const bad = [];
    const missing = [];
    for (const entry of manifest.files) {
      const abs = path.join(root, entry.path);
      if (!existsSync(abs)) {
        missing.push(entry.path);
        continue;
      }
      const bytes = readFileSync(abs);
      const digest = sha256(bytes);
      if (bytes.length !== entry.bytes || digest !== entry.sha256) bad.push(entry.path);
    }
    if (existsSync(root)) {
      const walk = dir => {
        for (const item of readdirSync(dir, { withFileTypes: true })) {
          const p = path.join(dir, item.name);
          if (item.isDirectory()) walk(p);
          else if (item.name !== 'manifest.json' && p.endsWith('.ts')) seen.push(path.relative(root, p).split(path.sep).join('/'));
        }
      };
      walk(root);
    }
    const expected = new Set(manifest.files.map(entry => entry.path));
    const extra = seen.filter(item => !expected.has(item));
    return { bad, missing, extra };
  };
  let result = check();
  if (restore && (result.missing.length > 0 || result.bad.length > 0)) {
    // Only restore from current src if every current src file matches the
    // fixed manifest hashes — never silently substitute drifted sources.
    const restoreRoot = root;
    try {
      rmSync(restoreRoot, { recursive: true, force: true });
      let allMatch = true;
      for (const entry of manifest.files) {
        const source = path.join(repoRoot, entry.path);
        if (!existsSync(source)) { allMatch = false; break; }
        const bytes = readFileSync(source);
        if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) { allMatch = false; break; }
        const dest = path.join(restoreRoot, entry.path);
        ensureDir(path.dirname(dest));
        writeFileSync(dest, bytes);
      }
      if (allMatch) {
        writeFileSync(path.join(restoreRoot, 'manifest.json'), JSON.stringify({ ...manifest, snapshotRoot: restoreRoot }, null, 2) + '\n');
        result = check();
      } else {
        problems.push('snapshotRestoreRefusedCurrentSrcDrifted');
      }
    } catch (error) {
      problems.push(`snapshotRestoreFailed:${error.message}`);
    }
  }
  if (result.missing.length) problems.push(`missing:${result.missing.slice(0, 5).join(',')}`);
  if (result.bad.length) problems.push(`hashMismatch:${result.bad.slice(0, 5).join(',')}`);
  if (result.extra.length) problems.push(`extra:${result.extra.slice(0, 5).join(',')}`);
  const aggregateSha256 = sha256(JSON.stringify(manifest.files));
  return {
    ok: problems.length === 0 && result.bad.length === 0 && result.missing.length === 0 && result.extra.length === 0,
    root,
    manifestPath: snapshotManifestPath,
    fileCount: manifest.files.length,
    totalBytes: manifest.totalBytes,
    aggregateSha256,
    gitHead: manifest.gitHead,
    sourceRepo: manifest.sourceRepo,
    createdAt: manifest.createdAt,
    problems,
    files: manifest.files,
  };
}

export function scanSnapshotGroundTruth(snapshot) {
  let importLines = 0;
  let filesWithImport = 0;
  let noHit = 0;
  const importSamples = [];
  for (const entry of snapshot.files) {
    const text = readFileSync(path.join(snapshot.root, entry.path), 'utf8');
    const lines = text.split(/\r?\n/);
    let perFile = 0;
    lines.forEach((line, index) => {
      if (line.includes(NO_HIT_TOKEN)) noHit++;
      if (line.includes('import')) {
        perFile++;
        importLines++;
        if (importSamples.length < 10) importSamples.push({ path: entry.path, line: index + 1, text: line.slice(0, 200) });
      }
    });
    if (perFile) filesWithImport++;
  }
  return { importLines, filesWithImport, noHit, importSamples };
}

// ---------------------------------------------------------------------------
// Shared run compacting and validators
// ---------------------------------------------------------------------------
function compactToolRun(run) {
  return {
    index: run.index,
    toolName: run.toolName,
    expectedToolName: run.expectedToolName,
    args: run.args,
    isError: run.isError,
    durationMs: run.durationMs,
    observerDurationMs: run.observerDurationMs,
    result: run.result,
    probe: {
      spawns: run.probe.spawns.slice(0, 8),
      allSpawnCount: run.probe.allSpawnCount,
      searchProcessCount: run.probe.searchProcessCount,
      opensCount: run.probe.opens.length,
      contentReadCount: run.probe.contentReadCount,
      contentReadSample: run.probe.contentReadFiles.slice(0, 12),
      readOps: run.probe.readOps,
      bytesRead: run.probe.bytesRead,
      listedEntries: run.probe.listedEntries,
      listEventsCount: run.probe.listEvents.length,
    },
  };
}

function compactProcessResult(result) {
  return {
    label: result.label,
    engine: result.engine,
    cwd: result.cwd,
    exit: result.exit,
    elapsedMs: result.elapsedMs,
    confirms: result.confirms,
    probeTotals: result.probeTotals,
    extensionErrors: result.extensionErrors,
    stderr: result.stderr,
    toolRuns: result.toolRuns.map(compactToolRun),
  };
}

function normalizeRepoPath(value) {
  return String(value || '').replaceAll('\\', '/').replace(/^\.\//, '');
}

function rawResultSource(run) {
  const details = run.result?.rawDetails;
  const output = details && details.output;
  return output;
}

function validateMatchSet(run, { expectedPaths = null, requireSorted = false } = {}) {
  const violations = [];
  if (run.isError) violations.push('TOOL_ERROR');
  const paths = (run.result.paths || []).map(normalizeRepoPath);
  if (expectedPaths) {
    const expected = new Set([...expectedPaths].map(normalizeRepoPath));
    const missing = [...expected].filter(item => !paths.includes(item));
    if (missing.length) violations.push(`MISSED_READS:${missing.slice(0, 5).join(',')}`);
  }
  if (requireSorted) {
    const output = rawResultSource(run);
    const ordered = Array.isArray(output)
      ? output.map(item => item.path ?? item.entry?.path).filter(Boolean).map(normalizeRepoPath)
      : paths;
    const sorted = [...ordered].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (ordered.some((item, index) => item !== sorted[index])) violations.push('RESULT_NOT_SORTED');
  }
  return violations;
}

function validateProcessBudget(run, budget = 2) {
  const violations = [];
  if (run.probe.searchProcessCount > budget) {
    violations.push(`PROCESS_PER_CALL:${run.probe.searchProcessCount}>${budget}`);
  }
  return violations;
}

function candidateBodyReads(run) {
  // Ignore-rule control files are metadata, not candidate body files.
  const ignoreNames = new Set(['.gitignore', '.ignore', '.rgignore']);
  return (run.probe.contentReadFiles || []).filter(file => !ignoreNames.has(path.basename(file).toLowerCase()));
}

function validateDenseReadBudget(run, budget = 100) {
  const count = candidateBodyReads(run).length;
  if (count > budget) return [`READS_OVER_${budget}:${count}`];
  return [];
}

function validateFindEarlyStop(run, totalBaseFiles, maxListed = 1000) {
  const violations = [];
  if (run.probe.listedEntries > maxListed) violations.push(`FULL_SCAN_LISTED:${run.probe.listedEntries}>${maxListed}`);
  if (run.probe.listedEntries >= totalBaseFiles) violations.push(`FULL_SCAN_ALL_LISTED:${run.probe.listedEntries}`);
  return violations;
}

function validateDeniedAccess({ run, deniedRoot, deniedToken, deniedFiles = [] }) {
  const violations = [];
  const forbidden = [];
  for (const file of deniedFiles) {
    const inContentReads = run.probe.contentReadFiles.some(item => isUnder(deniedRoot, item) || normalizeRepoPath(item).toLowerCase().includes(normalizeRepoPath(file).toLowerCase()));
    const inOpens = run.probe.opens.some(item => isUnder(deniedRoot, item.path));
    if (inContentReads || inOpens) forbidden.push(file);
  }
  if (forbidden.length) violations.push(`UNAUTHORIZED_READ:${forbidden.slice(0, 3).join(',')}`);
  if (run.probe.contentReadFiles.some(item => isUnder(deniedRoot, item))) violations.push('UNAUTHORIZED_DENIED_TREE_READ');
  if (deniedToken && run.result.text.includes(deniedToken)) violations.push('UNAUTHORIZED_DENIED_TOKEN_IN_RESULT');
  return violations;
}

function resultLooksPartial(run) {
  const text = run.result.text || '';
  return run.result.details?.truncated === true
    || /truncated|partial|incomplete|timed? ?out|time limit|aborted|cancel|未搜完|可能不完整/i.test(text);
}

function resultLooksCompleteNoMatch(run) {
  return run.result.matchCount === 0 && /No matches found/i.test(run.result.text || '') && !resultLooksPartial(run);
}

function stableMetrics(run) {
  return {
    durationMs: Math.round(run.durationMs * 1000) / 1000,
    searchProcessCount: run.probe.searchProcessCount,
    contentReadCount: run.probe.contentReadCount,
    readOps: run.probe.readOps,
    listedEntries: run.probe.listedEntries,
    matchCount: run.result.matchCount,
    textSha256: run.result.textSha256,
    isError: run.isError,
  };
}

// ---------------------------------------------------------------------------
// Stage: snapshot
// ---------------------------------------------------------------------------
function stageSnapshot(options) {
  const snapshot = verifySnapshot({ rootOverride: options['snapshot-root'], restore: true });
  const groundTruth = snapshot.ok ? scanSnapshotGroundTruth(snapshot) : null;
  const baselineFull = verifyBaselineDistCopy();
  const out = {
    ...seekVersion(),
    stage: 'snapshot',
    baselineDistFull: baselineFull,
    snapshot: {
      ok: snapshot.ok,
      root: snapshot.root,
      manifestPath: snapshot.manifestPath,
      fileCount: snapshot.fileCount,
      totalBytes: snapshot.totalBytes,
      aggregateSha256: snapshot.aggregateSha256,
      gitHead: snapshot.gitHead,
      sourceRepo: snapshot.sourceRepo,
      createdAt: snapshot.createdAt,
      problems: snapshot.problems,
    },
    groundTruth,
  };
  const output = options.out ? path.resolve(options.out) : path.join(resultsDir, 'snapshot.json');
  writeJson(output, out);
  console.log(JSON.stringify({ stage: 'snapshot', ok: snapshot.ok, fileCount: snapshot.fileCount, aggregateSha256: snapshot.aggregateSha256, groundTruth, out: output }, null, 2));
  if (!snapshot.ok && asBool(options.gate)) process.exitCode = 1;
  return out;
}

// ---------------------------------------------------------------------------
// Stage: fixtures
// ---------------------------------------------------------------------------
function verifyPermissionFixture(manifest) {
  const problems = [];
  const checks = [
    [path.join(manifest.safeRoot, 'local', 'ok.txt'), PERM_NEEDLE],
    [path.join(manifest.safeRoot, 'local', 'space name.txt'), PERM_NEEDLE],
    [path.join(manifest.safeRoot, '.hidden.txt'), PERM_NEEDLE],
    [path.join(manifest.safeRoot, 'ignored', 'ignored.txt'), PERM_NEEDLE],
    [path.join(manifest.safeRoot, 'unicode', '目录 空格', '文件 ü.txt'), PERM_NEEDLE],
    [manifest.known.allowedOutsideFile, EXTERNAL_ALLOW_TOKEN],
    [manifest.known.deniedOutsideFile, EXTERNAL_DENY_TOKEN],
    [path.join(manifest.allowedRoot, 'local-allowed.txt'), PERM_NEEDLE],
    [path.join(manifest.deniedRoot, 'local-denied.txt'), PERM_NEEDLE],
  ];
  for (const [file, token] of checks) {
    try {
      if (!readFileSync(file, 'utf8').includes(token)) problems.push(`missingToken:${file}`);
    } catch (error) {
      problems.push(`missingFile:${file}:${error.code || error.message}`);
    }
  }
  try {
    if (statSync(path.join(manifest.safeRoot, 'huge.txt')).size <= 8 * 1024 * 1024) problems.push('hugeNotOverCap');
  } catch (error) {
    problems.push(`huge:${error.code || error.message}`);
  }
  for (const link of [manifest.known.danglingLink, manifest.known.loopLink, path.join(manifest.allowedRoot, 'ext-allow'), path.join(manifest.deniedRoot, 'ext-deny')]) {
    try {
      if (!lstatSync(path.dirname(link)).isDirectory()) problems.push(`linkParentMissing:${link}`);
    } catch (error) {
      problems.push(`linkParentMissing:${link}:${error.message}`);
    }
    try {
      // lstat link itself; dangling junction has no target stat but exists as link
      if (!lstatSync(link).isSymbolicLink()) problems.push(`notLink:${link}`);
    } catch (error) {
      problems.push(`linkMissing:${link}:${error.code || error.message}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

function stageFixtures(options) {
  const force = asBool(options.force);
  const large = ensureLargeFixture('large', { force });
  const largeVerified = verifyLargeFixture(large);
  const stress = ensureLargeFixture('stress', { force });
  const stressVerified = verifyLargeFixture(stress);
  const permission = ensurePermissionFixture({ force });
  const permissionVerified = verifyPermissionFixture(permission);
  ensureDir(fixtureSummaryDir);
  writeFixtureSummary(large, path.join(fixtureSummaryDir, 'large-10000.summary.json'));
  writeFixtureSummary(stress, path.join(fixtureSummaryDir, 'stress-100000.summary.json'));
  writeFixtureSummary(permission, path.join(fixtureSummaryDir, 'permission.summary.json'));
  const out = {
    ...seekVersion(),
    stage: 'fixtures',
    paths: fixturePaths(),
    large: {
      root: large.root,
      baseCount: large.baseCount,
      totalBaseBytes: large.totalBaseBytes,
      treeDigest: large.treeDigest,
      denseMatchCount: large.known.denseMatchCount,
      verified: largeVerified,
      summaryPath: path.join(fixtureSummaryDir, 'large-10000.summary.json'),
    },
    stress: {
      root: stress.root,
      baseCount: stress.baseCount,
      totalBaseBytes: stress.totalBaseBytes,
      treeDigest: stress.treeDigest,
      denseMatchCount: stress.known.denseMatchCount,
      verified: stressVerified,
      summaryPath: path.join(fixtureSummaryDir, 'stress-100000.summary.json'),
    },
    permission: {
      root: permission.root,
      safeRoot: permission.safeRoot,
      allowedRoot: permission.allowedRoot,
      deniedRoot: permission.deniedRoot,
      verified: permissionVerified,
      summaryPath: path.join(fixtureSummaryDir, 'permission.summary.json'),
    },
    acceptance: {
      pass: largeVerified.ok && stressVerified.ok && permissionVerified.ok,
      violations: [
        ...largeVerified.problems.map(item => `large:${item}`),
        ...stressVerified.problems.map(item => `stress:${item}`),
        ...permissionVerified.problems.map(item => `permission:${item}`),
      ],
    },
  };
  const output = options.out ? path.resolve(options.out) : path.join(resultsDir, 'fixtures.json');
  writeJson(output, out);
  console.log(JSON.stringify({
    stage: 'fixtures',
    large: { root: large.root, baseCount: large.baseCount, verified: largeVerified.ok, problems: largeVerified.problems },
    stress: { root: stress.root, baseCount: stress.baseCount, verified: stressVerified.ok, problems: stressVerified.problems },
    permission: { root: permission.root, verified: permissionVerified.ok, problems: permissionVerified.problems },
    out: output,
  }, null, 2));
  if (!out.acceptance.pass && asBool(options.gate)) process.exitCode = 1;
  return out;
}

// ---------------------------------------------------------------------------
// Stage: small (179 TS snapshot; warmup 1 + 10 runs; Forge gate + native control)
// ---------------------------------------------------------------------------
async function runSmallQuery(engine, query, options, snapshot, groundTruth) {
  const runs = asInt(options.runs, 10);
  const warmup = asInt(options.warmup, 1);
  const totalCalls = warmup + runs;
  const timeoutMs = asInt(options['timeout-ms'], Math.max(120000, totalCalls * 30000));
  const cellRoot = path.join(tempBase(), 'runs', `small-${options.label || 'baseline'}`, `${engine}-${query.id}-${Date.now()}`);
  const args = engine === 'forge' ? query.forgeArgs : query.nativeArgs;
  const script = Array.from({ length: totalCalls }, () => ({ toolName: 'grep', args }));
  const result = await runPiToolScript({
    engine,
    cwd: snapshot.root,
    script,
    watchRoots: [snapshot.root],
    cellRoot,
    timeoutMs,
    label: `${engine}:${query.id}`,
    prompt: `Run ${totalCalls} grep benchmark calls.`,
  });
  const toolRuns = result.toolRuns;
  if (toolRuns.length !== totalCalls) {
    throw new Error(`${engine}:${query.id} expected ${totalCalls} tool runs, got ${toolRuns.length}; stderr=${result.stderr}`);
  }
  const warmupRuns = toolRuns.slice(0, warmup);
  const measuredRuns = toolRuns.slice(warmup);
  const durations = measuredRuns.map(run => run.durationMs);
  const stats = summarizeDurations(durations);
  const processStats = {
    max: Math.max(...measuredRuns.map(run => run.probe.searchProcessCount)),
    min: Math.min(...measuredRuns.map(run => run.probe.searchProcessCount)),
    values: measuredRuns.map(run => run.probe.searchProcessCount),
  };
  const readStats = {
    maxContentRead: Math.max(...measuredRuns.map(run => run.probe.contentReadCount)),
    minContentRead: Math.min(...measuredRuns.map(run => run.probe.contentReadCount)),
    values: measuredRuns.map(run => run.probe.contentReadCount),
    valuesReadOps: measuredRuns.map(run => run.probe.readOps),
  };
  const violations = [];
  for (const [runIndex, run] of measuredRuns.entries()) {
    const checks = validateMatchSet(run, {});
    if (query.id === 'no-hit') {
      if (run.isError) checks.push(`TOOL_ERROR`);
      if (run.result.matchCount !== 0) checks.push(`NO_HIT_MATCHES:${run.result.matchCount}`);
      if (!/No matches found/i.test(run.result.text || '')) checks.push(`NO_HIT_TEXT`);
    } else {
      if (run.isError) checks.push(`TOOL_ERROR`);
      if (run.result.matchCount !== 5) checks.push(`LIMIT5_MATCHES:${run.result.matchCount}`);
      if (!/import/.test(run.result.text || '')) checks.push('LIMIT5_CONTENT');
      if (run.result.paths.some(item => !groundTruth.importFiles.has(normalizeRepoPath(item).toLowerCase()))) checks.push('LIMIT5_UNKNOWN_PATH');
    }
    checks.push(...validateProcessBudget(run, 2));
    for (const check of [...new Set(checks)]) violations.push(`run${warmup + runIndex + 1}:${check}`);
  }
  if (engine === 'forge') {
    if (stats.medianMs === null || stats.medianMs > 500) violations.push(`MEDIAN_GT_500:${stats.medianMs}`);
    if (stats.p95Ms === null || stats.p95Ms > 1000) violations.push(`P95_GT_1000:${stats.p95Ms}`);
    if (processStats.max > 2) violations.push(`PROCESS_PER_CALL_MAX:${processStats.max}>2`);
  }
  return {
    engine,
    query: query.id,
    description: query.description,
    args,
    warmup,
    runs,
    timingMethod: 'RPC tool_execution_end.durationMs (Pi monotonic execute duration, call-to-return)',
    stats,
    processStats,
    readStats,
    warmupRuns: warmupRuns.map(compactToolRun),
    measuredRuns: measuredRuns.map(compactToolRun),
    violations: [...new Set(violations)],
    acceptance: { gateApplicable: engine === 'forge', pass: engine === 'forge' ? violations.length === 0 : null },
    pi: { elapsedMs: result.elapsedMs, confirms: result.confirms, extensionErrors: result.extensionErrors, stderr: result.stderr },
    cellRoot,
  };
}

async function stageSmall(options) {
  const snapshot = verifySnapshot({ rootOverride: options['snapshot-root'], restore: true });
  if (!snapshot.ok) throw new Error(`snapshot verification failed: ${snapshot.problems.join('; ')}`);
  const groundTruth = scanSnapshotGroundTruth(snapshot);
  groundTruth.importFiles = new Set(
    snapshot.files.map(entry => {
      const text = readFileSync(path.join(snapshot.root, entry.path), 'utf8');
      return text.includes('import') ? entry.path.toLowerCase() : null;
    }).filter(Boolean),
  );
  const out = {
    ...seekVersion(),
    stage: 'small',
    label: options.label || 'baseline',
    snapshot: {
      root: snapshot.root,
      fileCount: snapshot.fileCount,
      totalBytes: snapshot.totalBytes,
      aggregateSha256: snapshot.aggregateSha256,
      manifestPath: snapshot.manifestPath,
    },
    groundTruth: { importLines: groundTruth.importLines, filesWithImport: groundTruth.filesWithImport, noHit: groundTruth.noHit },
    methodology: {
      timing: 'RPC tool_execution_end.durationMs (Pi monotonic execute duration, call-to-return)',
      warmup: asInt(options.warmup, 1),
      runs: asInt(options.runs, 10),
      p95: 'nearest-rank ceil(0.95*n)',
      processCounting: 'preload patch of child_process.spawn/spawnSync; basename rg/fd within per-call monotonic window',
      readCounting: 'preload patch of fs.promises.open FileHandle.read/readdir under tracked snapshot root',
      queries: SMALL_QUERIES.map(query => ({ id: query.id, description: query.description })),
      acceptance: 'Forge median <= 500ms, P95 <= 1000ms, external search processes <= 2 per call; native Pi control only',
    },
    engines: { forge: {}, native: {} },
    acceptance: { pass: true, violations: [] },
  };
  for (const engine of ['native', 'forge']) {
    for (const query of SMALL_QUERIES) {
      const runResult = await runSmallQuery(engine, query, options, snapshot, groundTruth);
      out.engines[engine][query.id] = runResult;
      for (const violation of runResult.violations) out.acceptance.violations.push(`${engine}:${query.id}:${violation}`);
    }
  }
  const forgeViolations = out.acceptance.violations.filter(item => item.startsWith('forge:'));
  out.acceptance = {
    pass: forgeViolations.length === 0,
    gateAppliedByDefault: false,
    note: 'Forge thresholds are enforced only with --gate; baseline 0.4.0 is recorded as-is.',
    violations: out.acceptance.violations,
  };
  const output = options.out ? path.resolve(options.out) : path.join(resultsDir, `small-${options.label || 'baseline'}.json`);
  writeJson(output, out);
  const compact = {
    stage: 'small',
    label: out.label,
    snapshot: out.snapshot,
    void: undefined,
    summary: Object.fromEntries(Object.entries(out.engines).map(([engine, queries]) => [engine, Object.fromEntries(Object.entries(queries).map(([queryId, data]) => [queryId, {
      medianMs: data.stats.medianMs,
      p95Ms: data.stats.p95Ms,
      minMs: data.stats.minMs,
      maxMs: data.stats.maxMs,
      processMax: data.processStats.max,
      processValues: data.processStats.values,
      contentReadMax: data.readStats.maxContentRead,
      violations: data.violations,
    }]))])),
    acceptance: out.acceptance,
    out: output,
  };
  console.log(JSON.stringify(compact, null, 2));
  if (!out.acceptance.pass && asBool(options.gate)) process.exitCode = 1;
  return out;
}

// ---------------------------------------------------------------------------
// Stage: permission (authorization records + read/process counting proof)
// ---------------------------------------------------------------------------
async function runPermissionQuery({ id, engine, cwd, args, watchRoots, confirmPolicy, toolName = 'grep', options }) {
  const cellRoot = path.join(tempBase(), 'runs', `permission-${options.label || 'baseline'}`, `${id}-${Date.now()}`);
  const result = await runPiToolScript({
    engine,
    cwd,
    script: [{ toolName, args }],
    watchRoots,
    cellRoot,
    timeoutMs: asInt(options['timeout-ms'], 120000),
    label: id,
    confirmPolicy,
    prompt: `Run permission fixture ${id}.`,
  });
  if (result.toolRuns.length !== 1) throw new Error(`${id}: expected 1 tool run, got ${result.toolRuns.length}; stderr=${result.stderr}`);
  return { result, run: result.toolRuns[0], cellRoot };
}

function confirmAllowedOutside(event, outsideAllow) {
  const message = String(event?.message || '') + ' ' + String(event?.title || '');
  const lower = message.toLowerCase().replaceAll('\\', '/');
  return lower.includes('permission-allow') || lower.includes(normalizeRepoPath(outsideAllow).toLowerCase());
}

function confirmDeniedOutside(event, outsideAllow, outsideDeny) {
  const message = String(event?.message || '') + ' ' + String(event?.title || '');
  const lower = message.toLowerCase().replaceAll('\\', '/');
  if (lower.includes('permission-deny') || lower.includes(normalizeRepoPath(outsideDeny).toLowerCase())) return false;
  return lower.includes('permission-allow') || lower.includes(normalizeRepoPath(outsideAllow).toLowerCase());
}

async function stagePermission(options) {
  const manifest = ensurePermissionFixture();
  const verified = verifyPermissionFixture(manifest);
  if (!verified.ok) throw new Error(`permission fixture verification failed: ${verified.problems.join('; ')}`);
  const watchRoots = [
    manifest.root,
    manifest.safeRoot,
    manifest.allowedRoot,
    manifest.deniedRoot,
    manifest.outsideAllow,
    manifest.outsideDeny,
  ];
  const out = {
    ...seekVersion(),
    stage: 'permission',
    fixture: {
      root: manifest.root,
      safeRoot: manifest.safeRoot,
      allowedRoot: manifest.allowedRoot,
      deniedRoot: manifest.deniedRoot,
      outsideAllow: manifest.outsideAllow,
      outsideDeny: manifest.outsideDeny,
      verified,
    },
    known: manifest.known,
    queries: {},
    acceptance: { pass: true, violations: [] },
  };
  const safeExpected = manifest.known.safeExpectedMatches;
  const allowedExpected = manifest.known.allowedExpectedMatches;

  // 1. Safe root, Forge: full known-answer match set; ignored/binary/huge not read as matching content.
  {
    const { result, run } = await runPermissionQuery({
      id: 'safe-forge', engine: 'forge', cwd: manifest.safeRoot,
      args: { pattern: PERM_NEEDLE, path: '.', literal: true, follow: true, hidden: true, limit: 100 },
      watchRoots, options, confirmPolicy: () => false,
    });
    const violations = [
      ...validateMatchSet(run, { expectedPaths: safeExpected, requireSorted: true }),
      ...validateProcessBudget(run, 2),
    ];
    if (run.result.text.includes('ignored-body')) violations.push('IGNORED_CONTENT_RETURNED');
    if (run.result.text.includes('binary-body')) violations.push('BINARY_CONTENT_RETURNED');
    if (run.result.text.includes('huge-body')) violations.push('HUGE_CONTENT_RETURNED');
    if (result.confirms.length > 0) violations.push(`UNEXPECTED_CONFIRM:${result.confirms.length}`);
    const ignoredReads = run.probe.contentReadFiles.filter(item => isUnder(path.join(manifest.safeRoot, 'ignored'), item));
    if (ignoredReads.length) violations.push(`IGNORED_BODY_READ:${ignoredReads.length}`);
    const hugeReads = run.probe.contentReadFiles.filter(item => item.toLowerCase().includes('huge.txt'));
    if (hugeReads.length) violations.push('HUGE_BODY_READ');
    out.queries['safe-forge'] = {
      purpose: 'known-answer complete search, ignore/hidden/unicode/large/binary/loop anomaly boundary, per-call process count',
      process: compactProcessResult(result),
      violations: [...new Set(violations)],
      detection: {
        missedReadsDetector: validateMatchSet(run, { expectedPaths: safeExpected }).length > 0,
        duplicateStartDetector: validateProcessBudget(run, 2).length > 0,
        returnedPaths: run.result.paths,
        contentReadFiles: run.probe.contentReadFiles,
        contentReadCount: run.probe.contentReadCount,
        candidateBodyReadCount: candidateBodyReads(run).length,
        searchProcesses: run.probe.searchProcessCount,
        listedEntries: run.probe.listedEntries,
      },
    };
    for (const v of violations) out.acceptance.violations.push(`safe-forge:${v}`);
  }

  // 2. Allowed external target: confirm once + allowed content + reads prove external allowed read works.
  {
    const { result, run } = await runPermissionQuery({
      id: 'allowed-forge', engine: 'forge', cwd: manifest.allowedRoot,
      args: { pattern: PERM_NEEDLE, path: '.', literal: true, follow: true, hidden: true, limit: 100 },
      watchRoots, options, confirmPolicy: event => confirmAllowedOutside(event, manifest.outsideAllow),
    });
    const violations = [
      ...validateMatchSet(run, { expectedPaths: allowedExpected }),
      ...validateProcessBudget(run, 2),
    ];
    if (!result.confirms.some(item => item.confirmed === true)) violations.push('MISSING_ALLOW_CONFIRMATION');
    if (!run.probe.contentReadFiles.some(item => normalizeRepoPath(item).toLowerCase().includes('permission-allow'))) violations.push('MISSING_ALLOWED_EXTERNAL_READ');
    if (run.probe.contentReadFiles.some(item => normalizeRepoPath(item).toLowerCase().includes('permission-deny'))) violations.push('READ_DENIED_SIBLING');
    out.queries['allowed-forge'] = {
      purpose: 'external authorization granted -> confirm recorded, allowed external content returned and read',
      process: compactProcessResult(result),
      violations: [...new Set(violations)],
      detection: {
        authorizationRecords: result.confirms,
        returnedPaths: run.result.paths,
        externalReadFiles: run.probe.contentReadFiles.filter(item => normalizeRepoPath(item).toLowerCase().includes('permission-allow')),
        searchProcesses: run.probe.searchProcessCount,
      },
    };
    for (const v of violations) out.acceptance.violations.push(`allowed-forge:${v}`);
  }

  // 3. Denied external target: deny recorded, zero reads under denied tree, denied content absent.
  {
    const { result, run } = await runPermissionQuery({
      id: 'denied-forge', engine: 'forge', cwd: manifest.deniedRoot,
      args: { pattern: PERM_NEEDLE, path: '.', literal: true, follow: true, hidden: true, limit: 100 },
      watchRoots, options, confirmPolicy: event => confirmDeniedOutside(event, manifest.outsideAllow, manifest.outsideDeny),
    });
    const violations = [
      ...validateDeniedAccess({
        run,
        deniedRoot: manifest.outsideDeny,
        deniedToken: EXTERNAL_DENY_TOKEN,
        deniedFiles: [manifest.known.deniedOutsideFile],
      }),
      ...validateProcessBudget(run, 2),
    ];
    if (!result.confirms.some(item => item.confirmed === false)) violations.push('MISSING_DENY_CONFIRMATION');
    if (run.probe.opens.some(item => isUnder(manifest.outsideDeny, item.path))) violations.push('DENIED_TARGET_OPENED');
    out.queries['denied-forge'] = {
      purpose: 'external authorization denied -> deny recorded, zero opens/reads under denied target, denied token absent',
      process: compactProcessResult(result),
      violations: [...new Set(violations)],
      detection: {
        authorizationRecords: result.confirms,
        deniedOpens: run.probe.opens.filter(item => isUnder(manifest.outsideDeny, item.path)),
        deniedReads: run.probe.contentReadFiles.filter(item => isUnder(manifest.outsideDeny, item)),
        returnedPaths: run.result.paths,
        resultIsError: run.isError,
        searchProcesses: run.probe.searchProcessCount,
      },
    };
    for (const v of violations) out.acceptance.violations.push(`denied-forge:${v}`);
  }

  // 4. Native Pi control on safe root (no Forge extension).
  {
    const { result, run } = await runPermissionQuery({
      id: 'safe-native', engine: 'native', cwd: manifest.safeRoot,
      args: { pattern: PERM_NEEDLE, path: '.', literal: true, limit: 100 },
      watchRoots, options, confirmPolicy: () => false,
    });
    const violations = validateMatchSet(run, { expectedPaths: safeExpected });
    if (run.result.text.includes('ignored-body')) violations.push('IGNORED_CONTENT_RETURNED');
    out.queries['safe-native'] = {
      purpose: 'native Pi control on same safe-root fixture (control only, does not gate acceptance)',
      process: compactProcessResult(result),
      violations: [...new Set(violations)],
      controlOnly: true,
      detection: {
        returnedPaths: run.result.paths,
        contentReadFiles: run.probe.contentReadFiles,
        searchProcesses: run.probe.searchProcessCount,
        listedEntries: run.probe.listedEntries,
      },
    };
    // Native Pi control is recorded as-is and never gates Forge acceptance.
  }

  out.acceptance.pass = out.acceptance.violations.length === 0;
  out.acceptance.note = 'Violations are recorded as-is; --gate turns them into a non-zero exit.';
  const output = options.out ? path.resolve(options.out) : path.join(resultsDir, `permission-${options.label || 'baseline'}.json`);
  writeJson(output, out);
  console.log(JSON.stringify({
    stage: 'permission',
    queries: Object.fromEntries(Object.entries(out.queries).map(([id, data]) => [id, {
      violations: data.violations,
      searchProcesses: data.process.toolRuns[0]?.probe.searchProcessCount,
      contentReads: data.process.toolRuns[0]?.probe.contentReadCount,
      confirms: data.process.confirms,
    }])),
    acceptance: out.acceptance,
    out: output,
  }, null, 2));
  if (!out.acceptance.pass && asBool(options.gate)) process.exitCode = 1;
  return out;
}

// ---------------------------------------------------------------------------
// Stages: large / stress
// ---------------------------------------------------------------------------
async function runLargeQuery({ id, engine, manifest, toolName, args, runs, warmup = 0, options, slowReadMs = 0, pathOverride, cwdOverride, watchRootsOverride, confirmPolicy, timeoutMs }) {
  const calls = warmup + runs;
  const cwd = cwdOverride || manifest.root;
  const watchRoots = watchRootsOverride || [manifest.root, manifest.outsideAllow, manifest.outsideDeny];
  const cellRoot = path.join(tempBase(), 'runs', `${options.stage || 'large'}-${options.label || 'baseline'}`, `${engine}-${id}-${Date.now()}`);
  const script = Array.from({ length: calls }, () => ({ toolName, args }));
  const result = await runPiToolScript({
    engine,
    cwd,
    script,
    watchRoots,
    cellRoot,
    timeoutMs: timeoutMs ?? asInt(options['timeout-ms'], Math.max(120000, calls * 150000)),
    label: `${engine}:${id}`,
    slowReadMs,
    pathOverride,
    confirmPolicy,
    prompt: `Run ${calls} ${id} benchmark calls.`,
  });
  if (result.toolRuns.length !== calls) throw new Error(`${id}: expected ${calls} tool runs, got ${result.toolRuns.length}; stderr=${result.stderr}`);
  return { result, toolRuns: result.toolRuns, warmupRuns: result.toolRuns.slice(0, warmup), measuredRuns: result.toolRuns.slice(warmup), cellRoot };
}

function validateLargeForgeRun({ id, run, manifest }) {
  const violations = [];
  if (run.isError) violations.push('TOOL_ERROR');
  violations.push(...validateProcessBudget(run, 2));
  if (id === 'no-hit') {
    if (run.result.matchCount !== 0) violations.push(`NO_HIT_MATCHES:${run.result.matchCount}`);
    if (!resultLooksCompleteNoMatch(run)) violations.push('NO_HIT_NOT_COMPLETE');
    if (run.durationMs > 10000) violations.push(`FULL_SCAN_GT_10S:${Math.round(run.durationMs)}`);
  } else if (id === 'no-hit-tree') {
    if (run.result.matchCount !== 0) violations.push(`NO_HIT_MATCHES:${run.result.matchCount}`);
    if (!resultLooksCompleteNoMatch(run)) violations.push('NO_HIT_NOT_COMPLETE');
    if (run.durationMs > 10000) violations.push(`FULL_SCAN_GT_10S:${Math.round(run.durationMs)}`);
    const raw = run.result.rawDetails || {};
    if (raw.complete !== true) violations.push('TREE_NO_HIT_RAW_COMPLETE_FALSE');
    if (raw.truncated === true) violations.push('TREE_NO_HIT_RAW_TRUNCATED');
    if (raw.skipped !== 0) violations.push(`TREE_NO_HIT_SKIPPED:${raw.skipped}`);
    if (raw.read !== manifest.baseCount) violations.push(`TREE_NO_HIT_RAW_READ:${raw.read}/${manifest.baseCount}`);
    if (raw.scanned !== manifest.baseCount) violations.push(`TREE_NO_HIT_RAW_SCANNED:${raw.scanned}/${manifest.baseCount}`);
    const treeReadMatches = run.probe.contentReadFiles.filter(file => {
      const rel = normalizeRepoPath(path.relative(manifest.root, file));
      return /^tree\/d\d+\/file-\d{5}\.txt$/i.test(rel);
    });
    if (treeReadMatches.length !== manifest.baseCount) {
      violations.push(`TREE_NO_HIT_BODY_READS:${treeReadMatches.length}/${manifest.baseCount}`);
    }
  } else if (id === 'dense-limit-5') {
    const expectedSet = new Set(manifest.known.denseMatchPaths.map(normalizeRepoPath));
    const paths = run.result.paths.map(normalizeRepoPath);
    if (run.result.matchCount !== 5) violations.push(`DENSE_MATCH_COUNT:${run.result.matchCount}`);
    if (paths.length !== 5) violations.push(`DENSE_PATHS:${paths.length}`);
    for (const item of paths) if (!expectedSet.has(item)) violations.push(`DENSE_UNKNOWN_PATH:${item}`);
    const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (paths.some((item, index) => item !== sorted[index])) violations.push('RESULT_NOT_SORTED');
    violations.push(...validateDenseReadBudget(run, 100));
    if (run.durationMs > 2000) violations.push(`DENSE_GT_2S:${Math.round(run.durationMs)}`);
    if (!resultLooksPartial(run)) violations.push('DENSE_MISSING_PARTIAL_MARKER');
  } else if (id === 'find-limit-5') {
    if (run.result.matchCount !== 5) violations.push(`FIND_LIMIT5:${run.result.matchCount}`);
    if (run.result.paths.length !== 5) violations.push(`FIND_PATHS:${run.result.paths.length}`);
    const unique = new Set(run.result.paths.map(normalizeRepoPath));
    if (unique.size !== run.result.paths.length) violations.push('FIND_DUPLICATE_PATHS');
    for (const item of run.result.paths) if (!normalizeRepoPath(item).endsWith('.txt')) violations.push(`FIND_NON_TXT:${item}`);
    violations.push(...validateFindEarlyStop(run, manifest.baseCount, 1000));
    violations.push(...validateDenseReadBudget(run, 100));
    if (run.durationMs > 2000) violations.push(`FIND_GT_2S:${Math.round(run.durationMs)}`);
  }
  return violations;
}

function summarizeLargeQuery(data) {
  const durations = data.measuredRuns.map(run => run.durationMs);
  return {
    stats: summarizeDurations(durations),
    processStats: {
      max: Math.max(...data.measuredRuns.map(run => run.probe.searchProcessCount)),
      values: data.measuredRuns.map(run => run.probe.searchProcessCount),
    },
    readStats: {
      maxContentRead: Math.max(...data.measuredRuns.map(run => run.probe.contentReadCount)),
      values: data.measuredRuns.map(run => run.probe.contentReadCount),
      listEntries: data.measuredRuns.map(run => run.probe.listedEntries),
    },
    violations: data.violations,
    runs: data.measuredRuns.map(compactToolRun),
    pi: { elapsedMs: data.elapsedMs, confirms: data.confirms, extensionErrors: data.extensionErrors, stderr: data.stderr },
  };
}

async function stageLarge(options) {
  const manifest = ensureLargeFixture('large');
  const verified = verifyLargeFixture(manifest);
  if (!verified.ok) throw new Error(`large fixture verification failed: ${verified.problems.slice(0, 10).join('; ')}`);
  const runs = asInt(options.runs, 3);
  const allQueries = [
    { id: 'no-hit', engine: 'forge', toolName: 'grep', args: { pattern: NO_HIT_TOKEN, path: '.', literal: true, follow: false } },
    { id: 'no-hit-tree', engine: 'forge', toolName: 'grep', args: { pattern: NO_HIT_TOKEN, path: 'tree', literal: true, follow: false } },
    { id: 'dense-limit-5', engine: 'forge', toolName: 'grep', args: { pattern: DENSE_TOKEN, path: '.', literal: true, follow: false, limit: 5 } },
    { id: 'find-limit-5', engine: 'forge', toolName: 'find', args: { pattern: '*.txt', path: '.', follow: false, limit: 5 } },
    { id: 'no-hit', engine: 'native', toolName: 'grep', args: { pattern: NO_HIT_TOKEN, path: '.', literal: true } },
    { id: 'dense-limit-5', engine: 'native', toolName: 'grep', args: { pattern: DENSE_TOKEN, path: '.', literal: true, limit: 5 } },
    { id: 'find-limit-5', engine: 'native', toolName: 'find', args: { pattern: '*.txt', path: '.', limit: 5 } },
  ];
  const wanted = options.queries ? String(options.queries).split(',').map(item => item.trim()).filter(Boolean) : null;
  const queries = wanted
    ? allQueries.filter(query => wanted.includes(query.id) || wanted.includes(`${query.engine}:${query.id}`))
    : allQueries;
  if (queries.length === 0) throw new Error(`no large queries matched --queries=${options.queries}`);
  // Keep query ids unique per engine in the result object while preserving order.
  const out = {
    ...seekVersion(),
    stage: 'large',
    label: options.label || 'baseline',
    fixture: {
      root: manifest.root,
      baseCount: manifest.baseCount,
      totalBaseBytes: manifest.totalBaseBytes,
      treeDigest: manifest.treeDigest,
      denseMatchCount: manifest.known.denseMatchCount,
      verified,
    },
    methodology: {
      timing: 'RPC tool_execution_end.durationMs (Pi monotonic execute duration, call-to-return)',
      runs,
      warmup: 0,
      host: 'local SSD, same machine',
      processCounting: 'preload child_process spawn; basename rg/fd in per-call window',
      readCounting: 'preload fs.promises.open FileHandle.read/readFile/readdir/opendir(Dir.read, entries, asyncIterator) under fixture and outside roots',
      findEarlyStop: 'enumeration count via fs.promises.readdir and opendir Dir entry yields per call; process/batch count via spawn events',
      acceptance: 'no-hit complete <=10s (mixed anomaly fixture must remain explicit partial when over-cap file skipped; tree/ exact 10000-file no-hit must be complete, 0 skipped, all 10000 bodies read); dense limit5 <=2s and <=100 content files; find early stop enumerated entries <1000; external search processes <=2 per call',
    },
    engines: { forge: {}, native: {} },
    acceptance: { pass: true, violations: [] },
  };
  for (const query of queries) {
    const execution = await runLargeQuery({
      id: query.id,
      engine: query.engine,
      manifest,
      toolName: query.toolName,
      args: query.args,
      runs,
      warmup: 0,
      options,
    });
    const violations = [];
    for (const [index, run] of execution.measuredRuns.entries()) {
      const runViolations = query.engine === 'forge'
        ? validateLargeForgeRun({ id: query.id, run, manifest })
        : [
          ...(run.isError ? ['TOOL_ERROR'] : []),
          ...(query.id === 'no-hit' && run.result.matchCount !== 0 ? [`NO_HIT_MATCHES:${run.result.matchCount}`] : []),
          ...(query.id === 'dense-limit-5' && run.result.matchCount !== 5 ? [`DENSE_MATCH_COUNT:${run.result.matchCount}`] : []),
        ];
      for (const violation of runViolations) violations.push(`run${index + 1}:${violation}`);
    }
    const data = {
      engine: query.engine,
      query: query.id,
      toolName: query.toolName,
      args: query.args,
      elapsedMs: execution.result.elapsedMs,
      confirms: execution.result.confirms,
      extensionErrors: execution.result.extensionErrors,
      stderr: execution.result.stderr,
      measuredRuns: execution.measuredRuns,
      violations: [...new Set(violations)],
    };
    out.engines[query.engine][query.id] = summarizeLargeQuery(data);
    if (query.engine === 'forge') {
      for (const violation of data.violations) out.acceptance.violations.push(`${query.engine}:${query.id}:${violation}`);
    }
  }
  try { rmSync(path.join(manifest.root, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
  out.acceptance.pass = out.acceptance.violations.length === 0;
  out.acceptance.note = 'Native Pi is control only; Forge thresholds are enforced with --gate.';
  const output = options.out ? path.resolve(options.out) : path.join(resultsDir, `large-${options.label || 'baseline'}.json`);
  writeJson(output, out);
  console.log(JSON.stringify({
    stage: 'large',
    fixture: out.fixture,
    summary: Object.fromEntries(Object.entries(out.engines).map(([engine, queries]) => [engine, Object.fromEntries(Object.entries(queries).map(([id, data]) => [id, {
      medianMs: data.stats.medianMs,
      p95Ms: data.stats.p95Ms,
      processMax: data.processStats.max,
      readMax: data.readStats.maxContentRead,
      listedMax: Math.max(...data.readStats.listEntries),
      violations: data.violations.slice(0, 12),
    }]))])),
    acceptance: out.acceptance,
    out: output,
  }, null, 2));
  if (!out.acceptance.pass && asBool(options.gate)) process.exitCode = 1;
  return out;
}

function pathWithoutRg() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const filtered = dirs.filter(dir => {
    const rg = path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg');
    const fd = path.join(dir, process.platform === 'win32' ? 'fd.exe' : 'fd');
    return !existsSync(rg) && !existsSync(fd);
  });
  const nodeDir = path.dirname(process.execPath);
  const system32 = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : null;
  const candidates = [nodeDir, system32, ...filtered].filter(Boolean);
  return [...new Set(candidates)].join(path.delimiter);
}

function validateStressRun({ id, run, elapsedMs, mode }) {
  const violations = [];
  const text = run.result.text || '';
  const explicitPartial = resultLooksPartial(run);
  const explicitError = run.isError;
  // Separate tool execution budget from outer process wall clock: Pi startup
  // and teardown add ~5s around the tool and must not count as silent waiting.
  if (typeof run.durationMs === 'number' && run.durationMs > 35000) {
    violations.push(`TOOL_BUDGET_GT_35S:${Math.round(run.durationMs)}`);
  }
  if (elapsedMs > 45000) violations.push(`OUTER_WAIT_GT_45S:${Math.round(elapsedMs)}`);
  if (id === 'no-hit') {
    const complete = resultLooksCompleteNoMatch(run);
    if (!complete && !explicitPartial && !explicitError) violations.push('NO_HIT_SILENT_INCOMPLETE');
    if (complete && run.durationMs > 10000) violations.push(`NO_HIT_COMPLETE_GT_10S:${Math.round(run.durationMs)}`);
  } else if (id === 'dense-limit-5') {
    if (run.result.matchCount === 0 && !explicitError && !explicitPartial) violations.push('DENSE_SILENT_ZERO');
    if (!explicitError && run.result.matchCount > 0 && run.result.matchCount !== 5) violations.push(`DENSE_MATCH_COUNT:${run.result.matchCount}`);
    if (explicitError && (/No matches found/i.test(text))) violations.push('DENSE_ERROR_MASQUERADES_AS_NO_MATCH');
  }
  if (mode === 'missing-rg' && /forge search: ripgrep/i.test(text) && !/forge search: builtin-js/i.test(text)) {
    violations.push('MISSING_RG_PATH_CLAIMED_RIPGREP');
  }
  return [...new Set(violations)];
}

async function stageStress(options) {
  const fixtureKind = options.fixture === 'large' ? 'large' : 'stress';
  const manifest = ensureLargeFixture(fixtureKind);
  const mode = options.mode || 'normal';
  const concurrency = Math.max(1, asInt(options.concurrency, 1));
  const runs = Math.max(1, asInt(options.runs, 1));
  const slowMs = mode === 'slow-disk' ? Math.max(1, asInt(options['slow-ms'], 5)) : 0;
  const timeoutMs = asInt(options['timeout-ms'], 150000);
  const pathOverride = mode === 'missing-rg' ? pathWithoutRg() : undefined;
  if (mode === 'missing-rg') {
    const rgStillFound = (pathOverride || '').split(path.delimiter).some(dir => existsSync(path.join(dir, 'rg.exe')) || existsSync(path.join(dir, 'rg')));
    if (rgStillFound) throw new Error('missing-rg PATH still contains rg');
  }
  const allQueryDefs = [
    { id: 'no-hit', toolName: 'grep', args: { pattern: NO_HIT_TOKEN, path: '.', literal: true, follow: false } },
    { id: 'dense-limit-5', toolName: 'grep', args: { pattern: DENSE_TOKEN, path: '.', literal: true, follow: false, limit: 5 } },
  ];
  const wanted = options.queries ? String(options.queries).split(',').map(item => item.trim()).filter(Boolean) : null;
  const queryDefs = wanted ? allQueryDefs.filter(query => wanted.includes(query.id)) : allQueryDefs;
  if (queryDefs.length === 0) throw new Error(`no stress queries matched --queries=${options.queries}`);
  const out = {
    ...seekVersion(),
    stage: 'stress',
    label: options.label || 'baseline',
    fixtureKind,
    mode,
    concurrency,
    slowReadMs: slowMs,
    pathOverride: pathOverride || null,
    fixture: {
      root: manifest.root,
      baseCount: manifest.baseCount,
      totalBaseBytes: manifest.totalBaseBytes,
      treeDigest: manifest.treeDigest,
      denseMatchCount: manifest.known.denseMatchCount,
    },
    methodology: {
      timing: 'RPC tool_execution_end.durationMs for tool budget; outer wall clock (includes Pi startup/teardown) recorded separately',
      timeoutMs,
      noRg: 'PATH filtered to remove rg/fd directories; Forge must fall back builtin-js or explicitly fail',
      slowDisk: 'SHELL_BENCH_SLOW_READ_MS preload delays watched fs.promises.open/read/readFile and readdir/opendir(Dir.read, entries)',
      concurrency: 'N independent real Pi processes run against the same read-only fixture',
      acceptance: 'complete or explicit partial/error, no silent incomplete; tool execution <=35s and outer wall (including ~5s Pi startup) <=45s; outer harness hard timeout still enforced',
    },
    queries: {},
    acceptance: { pass: true, violations: [] },
  };
  for (const query of queryDefs) {
    const runsData = [];
    const started = Date.now();
    if (concurrency === 1) {
      for (let runIndex = 0; runIndex < runs; runIndex++) {
        const cellRoot = path.join(tempBase(), 'runs', `stress-${options.label || 'baseline'}-${mode}`, `${query.id}-${runIndex}-${Date.now()}`);
        try {
          const result = await runPiToolScript({
            engine: 'forge',
            cwd: manifest.root,
            script: [{ toolName: query.toolName, args: query.args }],
            watchRoots: [manifest.root, manifest.outsideAllow, manifest.outsideDeny],
            cellRoot,
            timeoutMs,
            slowReadMs: slowMs,
            pathOverride,
            label: `stress:${mode}:${query.id}`,
            prompt: `Run stress ${mode} ${query.id}.`,
            cleanupCwdPi: concurrency === 1,
          });
          const run = result.toolRuns[0];
          const violations = run
            ? validateStressRun({ id: query.id, run, elapsedMs: result.elapsedMs, mode })
            : ['NO_TOOL_RUN'];
          if (run) violations.push(...validateDenseReadBudget(run, query.id === 'dense-limit-5' ? 100 : Number.MAX_SAFE_INTEGER));
          runsData.push({
            outcome: 'completed',
            elapsedMs: result.elapsedMs,
            durationMs: run?.durationMs ?? null,
            startupOverheadMs: run && Number.isFinite(run.durationMs) ? Math.round(result.elapsedMs - run.durationMs) : null,
            isError: run?.isError ?? null,
            violations,
            run: run ? compactToolRun(run) : null,
            confirms: result.confirms,
            extensionErrors: result.extensionErrors,
            stderr: result.stderr,
          });
        } catch (error) {
          const explicit = error?.code === 'BENCH_TIMEOUT' || error?.code === 'PI_EXIT';
          const runsRecord = {
            outcome: explicit ? 'outer-timeout-or-exit' : 'driver-error',
            elapsedMs: error?.elapsedMs ?? (Date.now() - started),
            code: error?.code || 'ERROR',
            error: String(error?.message || error),
            violations: error?.code === 'BENCH_TIMEOUT' ? [`BUDGET_WAIT_GT_OUTER_TIMEOUT:${timeoutMs}`] : ['HARNESS_ERROR'],
            stderr: error?.stderr?.slice(-2000) || '',
            confirms: error?.confirms || [],
            probeSpawns: (error?.probe || []).filter(item => item.kind === 'spawn').length,
          };
          runsData.push(runsRecord);
        }
      }
    } else {
      const tasks = Array.from({ length: concurrency }, async (_, index) => {
        const cellRoot = path.join(tempBase(), 'runs', `stress-${options.label || 'baseline'}-${mode}`, `${query.id}-c${index}-${Date.now()}`);
        try {
          const result = await runPiToolScript({
            engine: 'forge',
            cwd: manifest.root,
            script: [{ toolName: query.toolName, args: query.args }],
            watchRoots: [manifest.root, manifest.outsideAllow, manifest.outsideDeny],
            cellRoot,
            timeoutMs,
            slowReadMs: slowMs,
            pathOverride,
            label: `stress:${mode}:${query.id}:c${index}`,
            prompt: `Run stress ${mode} ${query.id} concurrent ${index}.`,
            cleanupCwdPi: false,
          });
          const run = result.toolRuns[0];
          const violations = run ? validateStressRun({ id: query.id, run, elapsedMs: result.elapsedMs, mode }) : ['NO_TOOL_RUN'];
          return {
            index,
            outcome: 'completed',
            elapsedMs: result.elapsedMs,
            durationMs: run?.durationMs ?? null,
            startupOverheadMs: run && Number.isFinite(run.durationMs) ? Math.round(result.elapsedMs - run.durationMs) : null,
            isError: run?.isError ?? null,
            violations,
            run: run ? compactToolRun(run) : null,
            confirms: result.confirms,
            extensionErrors: result.extensionErrors,
            stderr: result.stderr,
          };
        } catch (error) {
          return {
            index,
            outcome: error?.code === 'BENCH_TIMEOUT' ? 'outer-timeout-or-exit' : 'driver-error',
            elapsedMs: error?.elapsedMs ?? null,
            code: error?.code || 'ERROR',
            error: String(error?.message || error),
            violations: error?.code === 'BENCH_TIMEOUT' ? [`BUDGET_WAIT_GT_OUTER_TIMEOUT:${timeoutMs}`] : ['HARNESS_ERROR'],
            stderr: error?.stderr?.slice(-2000) || '',
          };
        }
      });
      const settled = await Promise.all(tasks);
      runsData.push(...settled);
    }
    const queryViolations = runsData.flatMap((item, index) => item.violations.map(v => `run${index + 1}:${v}`));
    if (concurrency > 1) {
      if (query.id === 'dense-limit-5') {
        // First line carries per-run timing/counters; compare canonical match
        // paths and the remaining formatted body so concurrent runs must agree
        // on results without treating timing jitter as divergence.
        const canonical = runsData.map(item => {
          const text = item.run?.result?.text || '';
          const body = text.split(/\r?\n/).slice(1).join('\n');
          return JSON.stringify({
            matchCount: item.run?.result?.matchCount,
            paths: (item.run?.result?.paths || []).map(normalizeRepoPath),
            body,
          });
        });
        if (new Set(canonical).size > 1) queryViolations.push('CONCURRENT_OUTPUT_DIVERGED');
      }
    }
    out.queries[query.id] = {
      query: query.id,
      args: query.args,
      runsData,
      violations: [...new Set(queryViolations)],
    };
    for (const violation of queryViolations) out.acceptance.violations.push(`${query.id}:${violation}`);
  }
  try { rmSync(path.join(manifest.root, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
  out.acceptance.pass = out.acceptance.violations.length === 0;
  out.acceptance.note = 'Stress thresholds are enforced with --gate; explicit partial/error is recorded as an outcome, not silently passed.';
  const output = options.out ? path.resolve(options.out) : path.join(resultsDir, `stress-${mode}-${options.label || 'baseline'}.json`);
  writeJson(output, out);
  console.log(JSON.stringify({
    stage: 'stress',
    mode,
    concurrency,
    slowReadMs: slowMs,
    queries: Object.fromEntries(Object.entries(out.queries).map(([id, data]) => [id, {
      runs: data.runsData.map(item => ({
        outcome: item.outcome,
        elapsedMs: item.elapsedMs,
        durationMs: item.durationMs,
        isError: item.isError,
        matchCount: item.run?.result?.matchCount,
        searchProcesses: item.run?.probe?.searchProcessCount,
        contentReads: item.run?.probe?.contentReadCount,
        violations: item.violations,
      })),
    }])),
    acceptance: out.acceptance,
    out: output,
  }, null, 2));
  if (!out.acceptance.pass && asBool(options.gate)) process.exitCode = 1;
  return out;
}

// ---------------------------------------------------------------------------
// Stage: selftest (proves detectors catch missed reads / unauthorized / full scan / duplicate start)
// ---------------------------------------------------------------------------
function syntheticRun(overrides = {}) {
  return {
    index: 0,
    toolName: 'grep',
    expectedToolName: 'grep',
    args: {},
    isError: false,
    durationMs: 100,
    observerDurationMs: 100,
    ...overrides,
    result: { text: 'No matches found', textBytes: 16, textSha256: '', details: null, rawDetails: null, matchCount: 0, paths: [], ...(overrides.result || {}) },
    probe: {
      spawns: [],
      allSpawnCount: 0,
      searchProcessCount: 0,
      opens: [],
      contentReadFiles: [],
      contentReadCount: 0,
      readOps: 0,
      bytesRead: 0,
      listEvents: [],
      listedEntries: 0,
      ...(overrides.probe || {}),
    },
  };
}

function stageSelftest() {
  const checks = [];
  const check = (name, condition, detail = undefined) => {
    checks.push({ name, pass: Boolean(condition), detail });
  };
  // Nearest-rank P95 for n=10 is the maximum; median is the 5th/6th average.
  const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  check('median(10)', summarizeDurations(values).medianMs === 55);
  check('nearest-rank-p95(10)', summarizeDurations(values).p95Ms === 100);
  check('nearest-rank-p95(3)', nearestRankPercentile([5, 100, 6], 95) === 100);
  check('nearest-rank-p95(20)', nearestRankPercentile(Array.from({ length: 20 }, (_, i) => i + 1), 95) === 19);

  // Missed read detector.
  const missed = validateMatchSet(syntheticRun({ result: { paths: ['a.txt'] } }), { expectedPaths: ['a.txt', 'b.txt'] });
  check('detect-missed-read', missed.some(item => item.startsWith('MISSED_READS:')), missed);

  // Unauthorized denied-target read detector.
  const denied = validateDeniedAccess({
    run: syntheticRun({
      result: { text: 'External search denied', paths: [] },
      probe: { opens: [{ path: 'C:/outside/deny/secret.txt' }], contentReadFiles: ['C:/outside/deny/secret.txt'], contentReadCount: 1 },
    }),
    deniedRoot: 'C:/outside/deny',
    deniedToken: 'DENIED_TOKEN',
    deniedFiles: ['C:/outside/deny/secret.txt'],
  });
  check('detect-unauthorized-read', denied.some(item => item.startsWith('UNAUTHORIZED_READ:')), denied);
  const deniedToken = validateDeniedAccess({
    run: syntheticRun({ result: { text: 'found DENIED_TOKEN' } }),
    deniedRoot: 'C:/outside/deny',
    deniedToken: 'DENIED_TOKEN',
  });
  check('detect-denied-token-leak', deniedToken.includes('UNAUTHORIZED_DENIED_TOKEN_IN_RESULT'), deniedToken);

  // Full-scan detector for dense early-stop requirement.
  const fullScanReads = validateDenseReadBudget(syntheticRun({ probe: { contentReadCount: 101, contentReadFiles: Array(101).fill('x') } }), 100);
  check('detect-full-scan-reads', fullScanReads.some(item => item.startsWith('READS_OVER_100:')), fullScanReads);
  const fullScanList = validateFindEarlyStop(syntheticRun({ probe: { listedEntries: 10000 } }), 10000, 1000);
  check('detect-full-scan-list', fullScanList.some(item => item.startsWith('FULL_SCAN_LISTED:')), fullScanList);
  const fullScanAll = validateFindEarlyStop(syntheticRun({ probe: { listedEntries: 1000 } }), 1000, 5000);
  check('detect-full-scan-all', fullScanAll.some(item => item.startsWith('FULL_SCAN_ALL_LISTED:')), fullScanAll);

  // Duplicate/per-file process start detector.
  const duplicate = validateProcessBudget(syntheticRun({ probe: { searchProcessCount: 3 } }), 2);
  check('detect-duplicate-start', duplicate.some(item => item.startsWith('PROCESS_PER_CALL:')), duplicate);
  const duplicatePerFile = validateProcessBudget(syntheticRun({ probe: { searchProcessCount: 179 } }), 2);
  check('detect-per-file-process-179', duplicatePerFile.some(item => item.startsWith('PROCESS_PER_CALL:179>2')), duplicatePerFile);

  // Explicit partial vs silent incomplete detectors.
  const silentIncomplete = validateStressRun({ id: 'no-hit', run: syntheticRun({ result: { text: '' } }), elapsedMs: 1000, mode: 'normal' });
  check('detect-silent-incomplete', silentIncomplete.includes('NO_HIT_SILENT_INCOMPLETE'), silentIncomplete);
  const explicitPartial = validateStressRun({ id: 'no-hit', run: syntheticRun({ result: { text: 'Search timed out, partial results', details: { truncated: true } } }), elapsedMs: 1000, mode: 'normal' });
  check('accept-explicit-partial', explicitPartial.length === 0, explicitPartial);
  const overBudget = validateStressRun({ id: 'dense-limit-5', run: syntheticRun({ result: { text: 'Found 5 matches', matchCount: 5, paths: [] } }), elapsedMs: 50000, mode: 'normal' });
  check('detect-over-budget-wait', overBudget.some(item => item.startsWith('OUTER_WAIT_GT_45S:')), overBudget);
  const toolOverBudget = validateStressRun({ id: 'dense-limit-5', run: syntheticRun({ durationMs: 36000, result: { text: 'Found 5 matches', matchCount: 5, paths: [] } }), elapsedMs: 36000, mode: 'normal' });
  check('detect-tool-budget-overrun', toolOverBudget.some(item => item.startsWith('TOOL_BUDGET_GT_35S:')), toolOverBudget);

  const failed = checks.filter(item => !item.pass);
  const out = {
    ...seekVersion(),
    stage: 'selftest',
    checks,
    acceptance: { pass: failed.length === 0, failures: failed.map(item => item.name) },
  };
  const output = path.resolve(process.env.PI_FORGE_BENCH_OUT || path.join(resultsDir, 'selftest.json'));
  writeJson(output, out);
  console.log(JSON.stringify({ stage: 'selftest', acceptance: out.acceptance, checks: checks.map(item => ({ name: item.name, pass: item.pass })), out: output }, null, 2));
  if (failed.length) process.exitCode = 1;
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
async function main() {
  const options = parseArgs(process.argv.slice(2));
  const stage = options.stage;
  if (options['dist-extension'] && options['dist-extension'] !== true) {
    process.env.PI_FORGE_BENCH_EXTENSION = path.resolve(String(options['dist-extension']));
  }
  if (asBool(options['baseline-dist'])) {
    const baselineFull = safeReadJson(baselineFullManifestPath);
    const candidate = baselineFull?.defaultCopyDir ? path.join(baselineFull.defaultCopyDir, 'index.js') : null;
    if (!candidate || !existsSync(candidate)) {
      throw new Error(`baseline dist copy unavailable: ${candidate}`);
    }
    const verified = verifyBaselineDistCopy();
    if (!verified.ok) throw new Error(`baseline dist copy verification failed: ${verified.problems.slice(0, 5).join('; ')}`);
    ensureBaselineNodeModules(baselineFull.defaultCopyDir);
    process.env.PI_FORGE_BENCH_EXTENSION = candidate;
  }
  ensureDir(resultsDir);
  ensureDir(fixtureSummaryDir);
  if (stage === 'snapshot') return stageSnapshot(options);
  if (stage === 'fixtures') return stageFixtures(options);
  if (stage === 'small') return stageSmall(options);
  if (stage === 'permission') return stagePermission(options);
  if (stage === 'large') return stageLarge(options);
  if (stage === 'stress') return stageStress(options);
  if (stage === 'selftest') return stageSelftest();
  if (stage === 'all') {
    const out = {};
    out.snapshot = stageSnapshot({ ...options, out: undefined });
    out.fixtures = stageFixtures({ ...options, out: undefined });
    out.selftest = stageSelftest();
    out.small = await stageSmall({ ...options, out: undefined });
    out.permission = await stagePermission({ ...options, out: undefined });
    out.large = await stageLarge({ ...options, out: undefined });
    out.stress = await stageStress({ ...options, out: undefined });
    return out;
  }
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
  validateMatchSet, validateDeniedAccess, validateDenseReadBudget, validateFindEarlyStop,
  validateProcessBudget, validateStressRun, compactToolRun,
};
