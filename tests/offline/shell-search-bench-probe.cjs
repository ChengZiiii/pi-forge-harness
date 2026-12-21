// Preload probe for tests/offline/shell-search-bench.mjs.
// Records external search process spawns and file access under tracked roots
// without changing host/tool semantics. Events are buffered in memory and
// flushed at tool boundaries/process exit to avoid per-read disk overhead.
'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const cp = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');

const logPath = process.env.SHELL_BENCH_PROBE_LOG;
const mono = () => performance.timeOrigin + performance.now();

function parseRoots() {
  try {
    const value = JSON.parse(process.env.SHELL_BENCH_WATCH_ROOTS || '[]');
    if (!Array.isArray(value)) return [];
    return value.map(root => normalizePath(path.resolve(String(root))));
  } catch {
    return [];
  }
}

function normalizePath(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const watchRoots = parseRoots();
const slowReadMs = Math.max(0, Number(process.env.SHELL_BENCH_SLOW_READ_MS || 0) || 0);
let buffer = [];
let bufferChars = 0;

function isWatched(candidate) {
  if (!candidate || watchRoots.length === 0) return false;
  const normalized = normalizePath(candidate);
  for (const root of watchRoots) {
    if (normalized === root) return true;
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    if (normalized.startsWith(prefix)) return true;
  }
  return false;
}

function flushLog() {
  if (!logPath || buffer.length === 0) return;
  const payload = buffer.join('') + '\n';
  buffer = [];
  bufferChars = 0;
  try {
    fs.appendFileSync(logPath, payload);
  } catch {
    /* probing must never break the host */
  }
}

function writeLog(entry) {
  if (!logPath) return;
  const line = JSON.stringify({ ...entry, at: mono() }) + '\n';
  buffer.push(line);
  bufferChars += line.length;
  if (buffer.length >= 2048 || bufferChars >= 512 * 1024) flushLog();
}

// Active opendir() handles are finalized before flushing so early-stop and
// partial enumeration counts are visible even when the caller breaks out.
const activeDirs = new Set();

function finalizeActiveDirs() {
  for (const tracker of [...activeDirs]) tracker.finalize(false);
}

// Observer/tool-end and process exit hooks flush pending buffered events.
globalThis.__shellBenchProbeFlush = () => {
  finalizeActiveDirs();
  flushLog();
};
process.on('exit', () => {
  finalizeActiveDirs();
  flushLog();
});
process.on('beforeExit', () => {
  finalizeActiveDirs();
  flushLog();
});

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// --- external processes ----------------------------------------------------
function toCommand(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  return String(value);
}

const originalSpawn = cp.spawn;
cp.spawn = function probedSpawn(command, args, options) {
  writeLog({
    kind: 'spawn',
    sync: false,
    command: toCommand(command),
    args: Array.isArray(args) ? args.map(String) : [],
    cwd: options && typeof options === 'object' && typeof options.cwd === 'string' ? options.cwd : undefined,
  });
  return originalSpawn.apply(this, arguments);
};

const originalSpawnSync = cp.spawnSync;
cp.spawnSync = function probedSpawnSync(command, args, options) {
  writeLog({
    kind: 'spawn',
    sync: true,
    command: toCommand(command),
    args: Array.isArray(args) ? args.map(String) : [],
    cwd: options && typeof options === 'object' && typeof options.cwd === 'string' ? options.cwd : undefined,
  });
  return originalSpawnSync.apply(this, arguments);
};

// --- fs promises: open/read/readFile/list ----------------------------------
const originalOpen = fsp.open;
fsp.open = function probedOpen(target, ...rest) {
  const raw = typeof target === 'string' ? target : target instanceof URL ? target : null;
  if (!raw) return originalOpen.call(this, target, ...rest);
  const resolved = raw instanceof URL ? require('node:url').fileURLToPath(raw) : path.resolve(raw);
  if (!isWatched(resolved)) return originalOpen.call(this, target, ...rest);
  writeLog({ kind: 'open', path: resolved, flags: String(rest[0] ?? 'r') });
  const pending = slowReadMs > 0
    ? delay(slowReadMs).then(() => originalOpen.call(this, target, ...rest))
    : originalOpen.call(this, target, ...rest);
  return pending.then(handle => {
    if (!handle || typeof handle.read !== 'function') return handle;
    const originalRead = handle.read.bind(handle);
    handle.read = async function probedRead(...readArgs) {
      if (slowReadMs > 0) await delay(slowReadMs);
      const result = await originalRead(...readArgs);
      if (result && Number(result.bytesRead) > 0) {
        writeLog({ kind: 'read', path: resolved, bytes: Number(result.bytesRead), api: 'FileHandle.read' });
      }
      return result;
    };
    if (typeof handle.readFile === 'function') {
      const originalHandleReadFile = handle.readFile.bind(handle);
      handle.readFile = async function probedHandleReadFile(...readArgs) {
        if (slowReadMs > 0) await delay(slowReadMs);
        const result = await originalHandleReadFile(...readArgs);
        const bytes = Buffer.isBuffer(result) ? result.length : String(result || '').length;
        if (bytes > 0) writeLog({ kind: 'read', path: resolved, bytes, api: 'FileHandle.readFile' });
        return result;
      };
    }
    return handle;
  });
};

const originalReadFile = fsp.readFile;
fsp.readFile = async function probedReadFile(target, ...rest) {
  const raw = typeof target === 'string' ? target : target instanceof URL ? primaryUrlPath(target) : null;
  const resolved = raw ? path.resolve(raw) : null;
  const watched = resolved ? isWatched(resolved) : false;
  if (watched) {
    writeLog({ kind: 'open', path: resolved, flags: 'readFile' });
    if (slowReadMs > 0) await delay(slowReadMs);
  }
  const result = await originalReadFile.call(this, target, ...rest);
  if (watched) {
    const bytes = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(String(result || ''), 'utf8');
    if (bytes > 0) writeLog({ kind: 'read', path: resolved, bytes, api: 'fs.readFile' });
  }
  return result;
};

function primaryUrlPath(url) {
  try {
    return require('node:url').fileURLToPath(url);
  } catch {
    return null;
  }
}

const originalReaddir = fsp.readdir;
fsp.readdir = async function probedReaddir(target, ...rest) {
  if (slowReadMs > 0 && typeof target === 'string' && isWatched(path.resolve(target))) await delay(slowReadMs);
  const entries = await originalReaddir.call(this, target, ...rest);
  if (typeof target === 'string') {
    const resolved = path.resolve(target);
    if (isWatched(resolved)) {
      writeLog({ kind: 'list', path: resolved, entries: entries.length, api: 'fs.readdir' });
    }
  }
  return entries;
};

function wrapDir(dir, resolved) {
  const tracker = {
    entries: 0,
    logged: false,
    finalize(complete) {
      if (tracker.logged) return;
      tracker.logged = true;
      activeDirs.delete(tracker);
      writeLog({
        kind: 'list',
        path: resolved,
        entries: tracker.entries,
        api: 'Dir',
        complete,
      });
    },
  };
  activeDirs.add(tracker);

  const originalRead = dir.read.bind(dir);
  dir.read = async function probedDirRead(...args) {
    if (slowReadMs > 0) await delay(slowReadMs);
    const entry = await originalRead(...args);
    if (entry) tracker.entries += 1;
    else tracker.finalize(true);
    return entry;
  };

  const originalEntries = (typeof dir.entries === 'function' ? dir.entries : fs.Dir.prototype.entries).bind(dir);
  const probedEntries = async function* probedDirEntries(...args) {
    const iterator = originalEntries(...args);
    try {
      while (true) {
        if (slowReadMs > 0) await delay(slowReadMs);
        const next = await iterator.next();
        if (next.done) {
          tracker.finalize(true);
          return;
        }
        tracker.entries += 1;
        yield next.value;
      }
    } finally {
      if (typeof iterator.return === 'function') {
        try { await iterator.return(); } catch { /* close errors belong to host */ }
      }
      tracker.finalize(false);
    }
  };
  dir.entries = probedEntries;
  dir[Symbol.asyncIterator] = probedEntries;

  const originalClose = dir.close.bind(dir);
  dir.close = async function probedDirClose(...args) {
    const result = await originalClose(...args);
    tracker.finalize(false);
    return result;
  };

  return dir;
}

const originalOpendir = fsp.opendir;
fsp.opendir = async function probedOpendir(target, ...rest) {
  const raw = typeof target === 'string' ? target : target instanceof URL ? primaryUrlPath(target) : null;
  const resolved = raw ? path.resolve(raw) : null;
  const watched = resolved ? isWatched(resolved) : false;
  if (watched && slowReadMs > 0) await delay(slowReadMs);
  const dir = await originalOpendir.call(this, target, ...rest);
  if (!watched || !dir) return dir;
  return wrapDir(dir, resolved);
};

syncBuiltinESMExports();
