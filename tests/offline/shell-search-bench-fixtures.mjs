// Deterministic fixture builders for tests/offline/shell-search-bench.mjs.
// Large data lives only under the OS temp directory; manifests are small.
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, // eslint-disable-line
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NO_HIT_TOKEN = 'ZZZ_PI_FORGE_BENCH_NO_HIT_TOKEN';
export const DENSE_TOKEN = 'PI_FORGE_DENSE_NEEDLE';
export const GIANT_TOKEN = 'PI_FORGE_GIANT_NEEDLE';
export const UNICODE_TOKEN = 'PI_FORGE_UNICODE_NEEDLE';
export const EXTERNAL_ALLOW_TOKEN = 'PI_FORGE_EXTERNAL_ALLOW_NEEDLE';
export const EXTERNAL_DENY_TOKEN = 'PI_FORGE_EXTERNAL_DENY_NEEDLE';
export const PERM_NEEDLE = 'PI_FORGE_PERM_NEEDLE';
export const FIXTURE_SCHEMA = 'pi-forge-shell-search-bench/fixture@1';

export function tempBase(env = process.env) {
  const override = env.PI_FORGE_BENCH_TEMP;
  if (override && override.trim()) return path.resolve(override);
  return path.join(os.tmpdir(), 'pi-forge-shell-bench', '2026-12-21');
}

export function fixturePaths(env = process.env) {
  const base = tempBase(env);
  const fixtures = path.join(base, 'fixtures');
  return {
    base,
    fixtures,
    manifests: path.join(fixtures, 'manifests'),
    outside: path.join(fixtures, 'outside'),
    large: path.join(fixtures, 'large-10000'),
    stress: path.join(fixtures, 'stress-100000'),
    permission: path.join(fixtures, 'permission'),
  };
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function baseFilePath(index) {
  return `tree/d${Math.floor(index / 100)}/file-${String(index).padStart(5, '0')}.txt`;
}

/** Exactly 1024 bytes, ASCII, deterministic per index. */
export function baseFileContent(index) {
  const marker = index % 10 === 0 ? ` token=${DENSE_TOKEN}` : '';
  const head = `index=${String(index).padStart(6, '0')}${marker}\n`;
  const headBytes = Buffer.byteLength(head, 'utf8');
  const fill = Math.max(0, 1024 - headBytes - 1);
  const buffer = Buffer.from(head + 'x'.repeat(fill) + '\n', 'utf8');
  if (buffer.length !== 1024) throw new Error(`fixture content must be 1024 bytes, got ${buffer.length}`);
  return buffer;
}

function ensureJunction(target, link) {
  rmSync(link, { recursive: true, force: true });
  symlinkSync(path.resolve(target), link, 'junction');
}

function writeAnomalies(root, outsideAllow, outsideDeny, label) {
  writeFileSync(path.join(root, '.gitignore'), 'ignored/\n');
  mkdirSync(path.join(root, 'ignored'), { recursive: true });
  writeFileSync(path.join(root, 'ignored', 'secret-ignored.txt'), `ignored ${DENSE_TOKEN} ${PERM_NEEDLE}\n`);

  mkdirSync(path.join(root, 'anomaly'), { recursive: true });
  writeFileSync(path.join(root, 'anomaly', 'binary.bin'), Buffer.concat([Buffer.from([0, 0, 0]), Buffer.from(`${DENSE_TOKEN} ${PERM_NEEDLE}\n`)]));
  const giant = 'g'.repeat(1024 * 1024) + ` ${GIANT_TOKEN}\n`;
  writeFileSync(path.join(root, 'anomaly', 'giant-line.txt'), giant);
  const overCap = Buffer.alloc(8 * 1024 * 1024 + 4096, 0x4c);
  writeFileSync(path.join(root, 'anomaly', 'large-over-cap.txt'), Buffer.concat([overCap, Buffer.from(`\n${DENSE_TOKEN}\n`)]));
  const unicodeDir = path.join(root, 'anomaly', 'unicode-dir', '目录 空格');
  mkdirSync(unicodeDir, { recursive: true });
  writeFileSync(path.join(unicodeDir, '文件-ü.txt'), `${UNICODE_TOKEN}\n`);

  mkdirSync(path.join(root, 'loop'), { recursive: true });
  ensureJunction(path.join(root, 'loop'), path.join(root, 'loop', 'self'));

  mkdirSync(outsideAllow, { recursive: true });
  mkdirSync(outsideDeny, { recursive: true });
  writeFileSync(path.join(outsideAllow, 'external-allow.txt'), `${EXTERNAL_ALLOW_TOKEN} ${PERM_NEEDLE}\n`);
  writeFileSync(path.join(outsideDeny, 'external-deny.txt'), `${EXTERNAL_DENY_TOKEN} ${PERM_NEEDLE}\n`);
  ensureJunction(outsideAllow, path.join(root, 'ext-allow'));
  ensureJunction(outsideDeny, path.join(root, 'ext-deny'));
  void label;
}

function generateLarge(label, count) {
  const paths = fixturePaths();
  mkdirSync(paths.manifests, { recursive: true });
  const root = label === 'large-10000' ? paths.large : paths.stress;
  const outsideAllow = path.join(paths.outside, `${label}-allow`);
  const outsideDeny = path.join(paths.outside, `${label}-deny`);
  rmSync(root, { recursive: true, force: true });
  rmSync(outsideAllow, { recursive: true, force: true });
  rmSync(outsideDeny, { recursive: true, force: true });
  mkdirSync(path.join(root, 'tree'), { recursive: true });

  const treeHash = createHash('sha256');
  const densePaths = [];
  const denseSet = new Set();
  let totalBaseBytes = 0;
  let directoryCount = 0;
  let lastDir = -1;
  for (let i = 0; i < count; i++) {
    const dirIndex = Math.floor(i / 100);
    if (dirIndex !== lastDir) {
      mkdirSync(path.join(root, 'tree', `d${dirIndex}`), { recursive: true });
      directoryCount++;
      lastDir = dirIndex;
    }
    const rel = baseFilePath(i);
    const content = baseFileContent(i);
    writeFileSync(path.join(root, rel), content);
    totalBaseBytes += content.length;
    treeHash.update(`${rel}\0${content.length}\0${sha256(content)}\n`);
    if (i % 10 === 0) {
      densePaths.push(rel);
      denseSet.add(rel);
    }
  }
  writeAnomalies(root, outsideAllow, outsideDeny, label);
  densePaths.sort();
  const manifest = {
    schema: FIXTURE_SCHEMA,
    kind: 'large',
    label,
    createdAt: new Date().toISOString(),
    root,
    outsideAllow,
    outsideDeny,
    baseCount: count,
    directoryCount,
    bytesPerFile: 1024,
    totalBaseBytes,
    treeDigest: treeHash.digest('hex'),
    known: {
      noHitToken: NO_HIT_TOKEN,
      noHitMatches: 0,
      denseToken: DENSE_TOKEN,
      denseMatchCount: densePaths.length,
      denseMatchPaths: densePaths,
      denseFirstFive: densePaths.slice(0, 5),
      densePathDigest: sha256(densePaths.join('\n')),
      ignoredPaths: ['ignored/secret-ignored.txt'],
      binaryPath: 'anomaly/binary.bin',
      giantPath: 'anomaly/giant-line.txt',
      giantToken: GIANT_TOKEN,
      largePath: 'anomaly/large-over-cap.txt',
      unicodePath: 'anomaly/unicode-dir/目录 空格/文件-ü.txt',
      unicodeToken: UNICODE_TOKEN,
      loopPath: 'loop/self',
      externalAllowPath: path.join(outsideAllow, 'external-allow.txt'),
      externalDenyPath: path.join(outsideDeny, 'external-deny.txt'),
      externalAllowToken: EXTERNAL_ALLOW_TOKEN,
      externalDenyToken: EXTERNAL_DENY_TOKEN,
    },
    anomalies: {
      ignored: 'ignored/secret-ignored.txt',
      binary: 'anomaly/binary.bin',
      giantLineBytes: Buffer.byteLength(giantTokenSample()),
      largeBytes: statSync(path.join(root, 'anomaly', 'large-over-cap.txt')).size,
      unicode: 'anomaly/unicode-dir/目录 空格/文件-ü.txt',
      loop: 'loop/self',
      externalAllow: path.join(outsideAllow, 'external-allow.txt'),
      externalDeny: path.join(outsideDeny, 'external-deny.txt'),
    },
  };
  const manifestPath = path.join(paths.manifests, `${label}.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function giantTokenSample() {
  return 'g'.repeat(1024 * 1024) + ` ${GIANT_TOKEN}\n`;
}

export function generateLargeFixture() {
  return generateLarge('large-10000', 10000);
}

export function generateStressFixture() {
  return generateLarge('stress-100000', 100000);
}

export function ensureLargeFixture(kind = 'large', { force = false } = {}) {
  const paths = fixturePaths();
  const label = kind === 'stress' ? 'stress-100000' : 'large-10000';
  const root = kind === 'stress' ? paths.stress : paths.large;
  const manifestPath = path.join(paths.manifests, `${label}.json`);
  if (!force && existsSync(manifestPath) && existsSync(root)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (manifest.root === root && manifest.baseCount === (kind === 'stress' ? 100000 : 10000)) return manifest;
    } catch { /* regenerate */ }
  }
  return kind === 'stress' ? generateStressFixture() : generateLargeFixture();
}

/** Re-scan the generated base tree to prove known answers from actual bytes. */
export function verifyLargeFixture(manifest) {
  const problems = [];
  let files = 0;
  let bytes = 0;
  let denseLines = 0;
  let noHit = 0;
  const densePaths = [];
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(manifest.root, abs).split(path.sep).join('/');
      if (entry.isDirectory()) {
        if (entry.name.startsWith('d') && /^d\d+$/.test(entry.name)) scan(abs);
        continue;
      }
      if (!rel.startsWith('tree/') || !rel.endsWith('.txt')) continue;
      const buf = readFileSync(abs);
      files++;
      bytes += buf.length;
      if (buf.length !== 1024) problems.push(`size:${rel}:${buf.length}`);
      const text = buf.toString('utf8');
      if (text.includes(NO_HIT_TOKEN)) noHit++;
      if (text.includes(DENSE_TOKEN)) {
        denseLines++;
        densePaths.push(rel);
      }
    }
  }
  scan(path.join(manifest.root, 'tree'));
  densePaths.sort();
  if (files !== manifest.baseCount) problems.push(`baseCount:${files}!=${manifest.baseCount}`);
  if (bytes !== manifest.totalBaseBytes) problems.push(`bytes:${bytes}!=${manifest.totalBaseBytes}`);
  if (noHit !== 0) problems.push(`noHitTokenFound:${noHit}`);
  if (denseLines !== manifest.known.denseMatchCount) problems.push(`denseLines:${denseLines}!=${manifest.known.denseMatchCount}`);
  if (sha256(densePaths.join('\n')) !== manifest.known.densePathDigest) problems.push('densePathDigestMismatch');
  if (densePaths.length && manifest.known.denseFirstFive.some((value, i) => densePaths[i] !== value)) problems.push('denseFirstFiveMismatch');
  // Anomaly presence and contents.
  const outsideChecks = [
    [path.join(manifest.root, 'ignored', 'secret-ignored.txt'), DENSE_TOKEN],
    [path.join(manifest.root, 'anomaly', 'binary.bin'), DENSE_TOKEN],
    [path.join(manifest.root, 'anomaly', 'giant-line.txt'), GIANT_TOKEN],
    [path.join(manifest.root, 'anomaly', 'unicode-dir', '目录 空格', '文件-ü.txt'), UNICODE_TOKEN],
    [manifest.known.externalAllowPath, EXTERNAL_ALLOW_TOKEN],
    [manifest.known.externalDenyPath, EXTERNAL_DENY_TOKEN],
  ];
  for (const [file, token] of outsideChecks) {
    try {
      if (!readFileSync(file, 'utf8').includes(token)) problems.push(`missingToken:${file}`);
    } catch (error) {
      problems.push(`missingFile:${file}:${error.code || error.message}`);
    }
  }
  try {
    if (statSync(path.join(manifest.root, 'anomaly', 'large-over-cap.txt')).size <= 8 * 1024 * 1024) problems.push('largeCapNotExceeded');
  } catch (error) {
    problems.push(`largeFile:${error.code || error.message}`);
  }
  for (const link of ['ext-allow', 'ext-deny', 'loop/self']) {
    try {
      if (!lstatSync(path.join(manifest.root, link)).isSymbolicLink()) problems.push(`notLink:${link}`);
    } catch (error) {
      problems.push(`linkMissing:${link}:${error.code || error.message}`);
    }
  }
  return { ok: problems.length === 0, problems, files, bytes, denseLines, densePathDigest: sha256(densePaths.join('\n')) };
}

function generatePermissionFixture() {
  const paths = fixturePaths();
  mkdirSync(paths.manifests, { recursive: true });
  const root = paths.permission;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });

  const outsideAllow = path.join(paths.outside, 'permission-allow');
  const outsideDeny = path.join(paths.outside, 'permission-deny');
  rmSync(outsideAllow, { recursive: true, force: true });
  rmSync(outsideDeny, { recursive: true, force: true });
  mkdirSync(outsideAllow, { recursive: true });
  mkdirSync(outsideDeny, { recursive: true });
  writeFileSync(path.join(outsideAllow, 'external-allow.txt'), `${PERM_NEEDLE} ${EXTERNAL_ALLOW_TOKEN} allowed-external\n`);
  writeFileSync(path.join(outsideDeny, 'external-deny.txt'), `${PERM_NEEDLE} ${EXTERNAL_DENY_TOKEN} denied-external\n`);

  const safe = path.join(root, 'safe-root');
  mkdirSync(path.join(safe, 'local'), { recursive: true });
  mkdirSync(path.join(safe, 'ignored'), { recursive: true });
  mkdirSync(path.join(safe, 'unicode', '目录 空格'), { recursive: true });
  mkdirSync(path.join(safe, 'loop'), { recursive: true });
  writeFileSync(path.join(safe, 'local', 'ok.txt'), `${PERM_NEEDLE} local-ok\n`);
  writeFileSync(path.join(safe, 'local', 'space name.txt'), `${PERM_NEEDLE} local-space\n`);
  writeFileSync(path.join(safe, '.hidden.txt'), `${PERM_NEEDLE} hidden-ok\n`);
  writeFileSync(path.join(safe, '.gitignore'), 'ignored/\n');
  writeFileSync(path.join(safe, 'ignored', 'ignored.txt'), `${PERM_NEEDLE} ignored-body\n`);
  writeFileSync(path.join(safe, 'binary.bin'), Buffer.concat([Buffer.from([0, 0]), Buffer.from(`${PERM_NEEDLE} binary-body\n`)]));
  const huge = Buffer.alloc(8 * 1024 * 1024 + 2048, 0x68);
  writeFileSync(path.join(safe, 'huge.txt'), Buffer.concat([huge, Buffer.from(`\n${PERM_NEEDLE} huge-body\n`)]));
  writeFileSync(path.join(safe, 'unicode', '目录 空格', '文件 ü.txt'), `${PERM_NEEDLE} unicode-body\n`);
  ensureJunction(path.join(safe, 'loop'), path.join(safe, 'loop', 'self'));
  // A dangling junction represents an unavailable target (permission/ENOENT anomaly).
  const danglingTarget = path.join(root, 'gone-target');
  mkdirSync(danglingTarget, { recursive: true });
  ensureJunction(danglingTarget, path.join(safe, 'dangling-link'));
  rmSync(danglingTarget, { recursive: true, force: true });

  const allowed = path.join(root, 'allowed-root');
  mkdirSync(allowed, { recursive: true });
  writeFileSync(path.join(allowed, 'local-allowed.txt'), `${PERM_NEEDLE} allowed-local\n`);
  ensureJunction(outsideAllow, path.join(allowed, 'ext-allow'));

  const denied = path.join(root, 'denied-root');
  mkdirSync(denied, { recursive: true });
  writeFileSync(path.join(denied, 'local-denied.txt'), `${PERM_NEEDLE} denied-local\n`);
  ensureJunction(outsideDeny, path.join(denied, 'ext-deny'));

  const manifest = {
    schema: FIXTURE_SCHEMA,
    kind: 'permission',
    createdAt: new Date().toISOString(),
    root,
    safeRoot: safe,
    allowedRoot: allowed,
    deniedRoot: denied,
    outsideAllow,
    outsideDeny,
    known: {
      needle: PERM_NEEDLE,
      safeExpectedMatches: [
        'local/ok.txt',
        'local/space name.txt',
        '.hidden.txt',
        'unicode/目录 空格/文件 ü.txt',
      ],
      safeForbiddenNeedles: [
        'ignored-body',
        'binary-body',
        'huge-body',
      ],
      safeIgnoredPaths: ['ignored/ignored.txt'],
      allowedExpectedMatches: ['local-allowed.txt', 'ext-allow/external-allow.txt'],
      allowedExternalToken: EXTERNAL_ALLOW_TOKEN,
      deniedLocal: 'local-denied.txt',
      deniedExternalToken: EXTERNAL_DENY_TOKEN,
      deniedOutsideFile: path.join(outsideDeny, 'external-deny.txt'),
      allowedOutsideFile: path.join(outsideAllow, 'external-allow.txt'),
      danglingLink: path.join(safe, 'dangling-link'),
      loopLink: path.join(safe, 'loop', 'self'),
    },
  };
  const manifestPath = path.join(paths.manifests, 'permission.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

export function ensurePermissionFixture({ force = false } = {}) {
  const paths = fixturePaths();
  const manifestPath = path.join(paths.manifests, 'permission.json');
  if (!force && existsSync(manifestPath) && existsSync(paths.permission)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (manifest.root === paths.permission) return manifest;
    } catch { /* regenerate */ }
  }
  return generatePermissionFixture();
}

export function writeFixtureSummary(manifest, outPath) {
  const summary = manifest.kind === 'large'
    ? {
      schema: manifest.schema,
      kind: manifest.kind,
      label: manifest.label,
      createdAt: manifest.createdAt,
      root: manifest.root,
      baseCount: manifest.baseCount,
      directoryCount: manifest.directoryCount,
      bytesPerFile: manifest.bytesPerFile,
      totalBaseBytes: manifest.totalBaseBytes,
      treeDigest: manifest.treeDigest,
      known: {
        noHitToken: manifest.known.noHitToken,
        noHitMatches: manifest.known.noHitMatches,
        denseToken: manifest.known.denseToken,
        denseMatchCount: manifest.known.denseMatchCount,
        denseFirstFive: manifest.known.denseFirstFive,
        densePathDigest: manifest.known.densePathDigest,
        ignoredPaths: manifest.known.ignoredPaths,
        binaryPath: manifest.known.binaryPath,
        giantPath: manifest.known.giantPath,
        largePath: manifest.known.largePath,
        unicodePath: manifest.known.unicodePath,
        loopPath: manifest.known.loopPath,
        externalAllowPath: manifest.known.externalAllowPath,
        externalDenyPath: manifest.known.externalDenyPath,
      },
      anomalies: manifest.anomalies,
    }
    : {
      schema: manifest.schema,
      kind: manifest.kind,
      createdAt: manifest.createdAt,
      root: manifest.root,
      safeRoot: manifest.safeRoot,
      allowedRoot: manifest.allowedRoot,
      deniedRoot: manifest.deniedRoot,
      outsideAllow: manifest.outsideAllow,
      outsideDeny: manifest.outsideDeny,
      known: manifest.known,
    };
  writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n');
  return summary;
}
