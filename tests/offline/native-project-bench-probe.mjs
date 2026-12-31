// Bench-specific preload probe for tests/offline/native-project-bench.mjs.
// The Pi main thread logs per-operation events to probe.jsonl (buffered).
// Node inherits NODE_OPTIONS --require preloads into worker_threads; workers
// must NOT write to the shared main log (mixed logs + timing pollution).
// Instead, each worker keeps in-memory counters for fs sync/async reads and
// diagnostics_channel 'pi-forge:win-read' events, emitting one compact delta
// summary to its own probe.jsonl.worker-<threadId>.jsonl file at each
// parentPort.postMessage task boundary. The harness tails those files after
// each round, so worker fs.openSync/readSync/closeSync and Koffi handle reads
// are attributed without interleaving shared logs or per-read I/O overhead.
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import dc from 'node:diagnostics_channel';
import { DENSE_TOKEN } from './native-project-bench-fixtures.mjs';
import { isMainThread, parentPort, threadId } from 'node:worker_threads';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

if (!isMainThread) {
  globalThis.__benchProbeScope = 'worker-thread';
  globalThis.__benchProbeThreadId = threadId;
  const fsp = fs.promises;
  const baseLog = process.env.SHELL_BENCH_PROBE_LOG;
  const workerLogPath = baseLog ? `${baseLog}.worker-${threadId}.jsonl` : null;
  const mono = () => performance.timeOrigin + performance.now();
  const ignoreNames = new Set(['.gitignore', '.ignore', '.rgignore']);

  function normalizePath(value) {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
  function parseRoots() {
    try {
      const value = JSON.parse(process.env.SHELL_BENCH_WATCH_ROOTS || '[]');
      if (!Array.isArray(value)) return [];
      return value.map(root => normalizePath(path.resolve(String(root))));
    } catch { return []; }
  }
  const watchRoots = parseRoots();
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

  const originalOpenSyncForLog = fs.openSync;
  const originalWriteSyncForLog = fs.writeSync;
  let logFd = null;
  function ensureLogFd() {
    if (!workerLogPath) return null;
    if (logFd !== null) return logFd;
    try { logFd = originalOpenSyncForLog(workerLogPath, 'a'); } catch { logFd = null; }
    return logFd;
  }

  const stats = { openOps: 0, readOps: 0, bytesRead: 0, readFileBytes: new Map(), listOps: 0, listedEntries: 0, spawns: [] };
  function addOpen(resolved) { if (resolved && isWatched(resolved)) stats.openOps++; }
  function addRead(resolved, bytes) {
    if (!resolved || !isWatched(resolved) || !(bytes > 0)) return;
    stats.readOps++;
    stats.bytesRead += bytes;
    stats.readFileBytes.set(resolved, (stats.readFileBytes.get(resolved) || 0) + bytes);
  }
  function addList(resolved, entries) {
    if (!resolved || !isWatched(resolved)) return;
    stats.listOps++;
    stats.listedEntries += Number(entries) || 0;
  }

  let winReadAggregate = null;
  function emitWorkerSummary() {
    const files = [...stats.readFileBytes.keys()];
    const candidateBody = files.filter(file => !ignoreNames.has(path.basename(file).toLowerCase()));
    const win = winReadAggregate || {};
    const payload = {
      kind: 'worker-summary',
      threadId,
      at: mono(),
      openOps: stats.openOps,
      readOps: stats.readOps,
      bytesRead: stats.bytesRead,
      readFiles: files.length,
      candidateBodyReadCount: candidateBody.length,
      readFileSample: candidateBody.slice(0, 12),
      listOps: stats.listOps,
      listedEntries: stats.listedEntries,
      spawnCount: stats.spawns.length,
      spawns: stats.spawns.slice(0, 6),
      winRead: {
        openStart: win.openStart || 0,
        openEnd: win.openEnd || 0,
        readStart: win.readStart || 0,
        readEnd: win.readEnd || 0,
        close: win.close || 0,
        bytes: win.bytes || 0,
        files: win.files ? win.files.size : 0,
        okFalse: win.okFalse || 0,
      },
    };
    const line = JSON.stringify(payload) + '\n';
    try {
      const fd = ensureLogFd();
      if (fd != null) originalWriteSyncForLog(fd, line);
    } catch { /* probing must never break the host */ }
    // Delta semantics: each worker-summary line covers work since the
    // previous task-boundary emit; the harness sums per-round lines.
    stats.openOps = 0;
    stats.readOps = 0;
    stats.bytesRead = 0;
    stats.readFileBytes.clear();
    stats.listOps = 0;
    stats.listedEntries = 0;
    stats.spawns.length = 0;
    if (winReadAggregate) {
      winReadAggregate.openStart = 0;
      winReadAggregate.openEnd = 0;
      winReadAggregate.readStart = 0;
      winReadAggregate.readEnd = 0;
      winReadAggregate.close = 0;
      winReadAggregate.bytes = 0;
      winReadAggregate.files.clear();
      winReadAggregate.okTrue = 0;
      winReadAggregate.okFalse = 0;
    }
  }

  winReadAggregate = subscribeWinReadChannel({ enabled: true, mainThread: false, threadId, isWatched });

  // --- worker async fs (covers the current fsp.open/read path) --------------
  const originalFspOpen = fsp.open;
  fsp.open = function probedWorkerFspOpen(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    const resolved = raw ? path.resolve(raw) : null;
    const watched = resolved ? isWatched(resolved) : false;
    if (watched) addOpen(resolved);
    const pending = originalFspOpen.call(this, target, ...rest);
    if (!watched) return pending;
    return pending.then(handle => {
      if (!handle || typeof handle.read !== 'function') return handle;
      const originalRead = handle.read.bind(handle);
      handle.read = async function probedWorkerHandleRead(...readArgs) {
        const result = await originalRead(...readArgs);
        if (result && Number(result.bytesRead) > 0) addRead(resolved, Number(result.bytesRead));
        return result;
      };
      if (typeof handle.readFile === 'function') {
        const originalHandleReadFile = handle.readFile.bind(handle);
        handle.readFile = async function probedWorkerHandleReadFile(...readArgs) {
          const result = await originalHandleReadFile(...readArgs);
          const bytes = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(String(result || ''), 'utf8');
          if (bytes > 0) addRead(resolved, bytes);
          return result;
        };
      }
      return handle;
    });
  };

  const originalFspReadFile = fsp.readFile;
  fsp.readFile = async function probedWorkerFspReadFile(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    const resolved = raw ? path.resolve(raw) : null;
    if (resolved) addOpen(resolved);
    const result = await originalFspReadFile.call(this, target, ...rest);
    if (resolved && result) {
      const bytes = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(String(result || ''), 'utf8');
      if (bytes > 0) addRead(resolved, bytes);
    }
    return result;
  };

  const originalFspReaddir = fsp.readdir;
  fsp.readdir = async function probedWorkerFspReaddir(target, ...rest) {
    const entries = await originalFspReaddir.call(this, target, ...rest);
    if (typeof target === 'string') addList(path.resolve(target), Array.isArray(entries) ? entries.length : 0);
    return entries;
  };

  // --- worker sync fs (openSync/readSync/closeSync/readFileSync) -------------
  const syncFds = new Map();
  const originalOpenSync = fs.openSync;
  fs.openSync = function probedWorkerOpenSync(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    const resolved = raw ? path.resolve(raw) : null;
    const watched = resolved ? isWatched(resolved) : false;
    if (watched) addOpen(resolved);
    const fd = originalOpenSync.apply(this, arguments);
    if (watched && fd != null) syncFds.set(fd, resolved);
    return fd;
  };
  const originalReadSync = fs.readSync;
  fs.readSync = function probedWorkerReadSync(fd, ...rest) {
    const resolved = syncFds.get(fd);
    const result = originalReadSync.call(this, fd, ...rest);
    const bytes = typeof result === 'number' ? result : Number(result?.bytesRead || 0);
    if (resolved && bytes > 0) addRead(resolved, bytes);
    return result;
  };
  const originalCloseSync = fs.closeSync;
  fs.closeSync = function probedWorkerCloseSync(fd, ...rest) {
    const resolved = syncFds.get(fd);
    const result = originalCloseSync.call(this, fd, ...rest);
    if (resolved) syncFds.delete(fd);
    return result;
  };
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function probedWorkerReadFileSync(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    const resolved = raw ? path.resolve(raw) : null;
    if (resolved) addOpen(resolved);
    const result = originalReadFileSync.apply(this, arguments);
    if (resolved && result) {
      const bytes = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(String(result || ''), 'utf8');
      if (bytes > 0) addRead(resolved, bytes);
    }
    return result;
  };
  const originalReaddirSync = fs.readdirSync;
  fs.readdirSync = function probedWorkerReaddirSync(target, ...rest) {
    const result = originalReaddirSync.apply(this, arguments);
    if (typeof target === 'string') addList(path.resolve(target), Array.isArray(result) ? result.length : 0);
    return result;
  };

  // --- spawn accounting (if a worker ever spawns rg) -------------------------
  const originalSpawn = cp.spawn;
  cp.spawn = function probedWorkerSpawn(command, args, options) {
    if (stats.spawns.length < 16) {
      stats.spawns.push({
        command: typeof command === 'string' ? command : String(command ?? ''),
        args: Array.isArray(args) ? args.map(String) : [],
        cwd: options && typeof options === 'object' && typeof options.cwd === 'string' ? options.cwd : undefined,
        sync: false,
      });
    }
    return originalSpawn.apply(this, arguments);
  };
  const originalSpawnSync = cp.spawnSync;
  cp.spawnSync = function probedWorkerSpawnSync(command, args, options) {
    if (stats.spawns.length < 16) {
      stats.spawns.push({
        command: typeof command === 'string' ? command : String(command ?? ''),
        args: Array.isArray(args) ? args.map(String) : [],
        cwd: options && typeof options === 'object' && typeof options.cwd === 'string' ? options.cwd : undefined,
        sync: true,
      });
    }
    return originalSpawnSync.apply(this, arguments);
  };

  // Emit one delta summary per task response, before the result is posted so
  // the harness sees it as soon as the main thread receives the response.
  if (parentPort && typeof parentPort.postMessage === 'function') {
    const originalPostMessage = parentPort.postMessage.bind(parentPort);
    parentPort.postMessage = function probedWorkerPostMessage(...args) {
      try { emitWorkerSummary(); } catch { /* never break worker */ }
      return originalPostMessage(...args);
    };
  }

  syncBuiltinESMExports();
} else {
  globalThis.__benchProbeScope = 'main-thread';
  globalThis.__benchProbeThreadId = 0;
  const fsp = fs.promises;
  const logPath = process.env.SHELL_BENCH_PROBE_LOG;
  const mono = () => performance.timeOrigin + performance.now();

  function normalizePath(value) {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  function parseRoots() {
    try {
      const value = JSON.parse(process.env.SHELL_BENCH_WATCH_ROOTS || '[]');
      if (!Array.isArray(value)) return [];
      return value.map(root => normalizePath(path.resolve(String(root))));
    } catch {
      return [];
    }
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
    const line = JSON.stringify({ ...entry, threadId: 0, at: mono() }) + '\n';
    buffer.push(line);
    bufferChars += line.length;
    if (buffer.length >= 2048 || bufferChars >= 512 * 1024) flushLog();
  }

  subscribeWinReadChannel({
    enabled: true,
    mainThread: true,
    threadId: 0,
    isWatched,
    // Main-thread channel events go into the same buffered log so ordering
    // with fs hooks stays monotonic per file.
    onEvent: entry => writeLog(entry),
  });

  const activeDirs = new Set();
  function finalizeActiveDirs() {
    for (const tracker of [...activeDirs]) tracker.finalize(false);
  }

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

  function toCommand(value) {
    if (typeof value === 'string') return value;
    if (value == null) return '';
    return String(value);
  }

  const originalSpawn = cp.spawn;
  cp.spawn = function probedSpawn(command, args, options) {
    // Count actual search starts only for the dense early-stop benchmark.
    const trace = Array.isArray(args) && args.includes(DENSE_TOKEN) && args.includes('--json') && /^rg(?:\.exe)?$/i.test(path.basename(command));
    if (trace) args = ['--trace', ...args.filter(arg => arg !== '--debug' && arg !== '--trace')];
    writeLog({
      kind: 'spawn',
      sync: false,
      command: toCommand(command),
      args: Array.isArray(args) ? args.map(String) : [],
      cwd: options && typeof options === 'object' && typeof options.cwd === 'string' ? options.cwd : undefined,
    });
    if (!trace) return originalSpawn.apply(this, arguments);
    const child = originalSpawn.call(this, command, args, options);
    let pending = '', starts = 0;
    child.stderr.on('data', chunk => {
      const lines = (pending + chunk.toString()).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) if (line.startsWith('rg: TRACE|rg::search|') && line.includes(': binary detection: BinaryDetection(')) starts++;
    });
    child.once('close', () => writeLog({ kind: 'rg-starts', starts }));
    return child;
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

  const originalOpen = fsp.open;
  fsp.open = function probedOpen(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? target : null;
    if (!raw) return originalOpen.call(this, target, ...rest);
    const resolved = raw instanceof URL ? fileURLToPath(raw) : path.resolve(raw);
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
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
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
        writeLog({ kind: 'list', path: resolved, entries: tracker.entries, api: 'Dir', complete });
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
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    const resolved = raw ? path.resolve(raw) : null;
    const watched = resolved ? isWatched(resolved) : false;
    if (watched && slowReadMs > 0) await delay(slowReadMs);
    const dir = await originalOpendir.call(this, target, ...rest);
    if (!watched || !dir) return dir;
    return wrapDir(dir, resolved);
  };

  // --- fs sync API (openSync/readSync/closeSync/readFileSync) ---------------
  // The accelerated path is moving to sync reads; they must be counted the
  // same way as the async hooks (opens + byte counts per file). One global
  // wrapper plus an fd→path map avoids nesting wrapper layers when several
  // descriptors are open at once.
  const syncFds = new Map();
  const originalOpenSync = fs.openSync;
  fs.openSync = function probedOpenSync(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    if (!raw) return originalOpenSync.call(this, target, ...rest);
    const resolved = path.resolve(raw);
    const watched = isWatched(resolved);
    if (watched) writeLog({ kind: 'open', path: resolved, flags: String(rest[0] ?? 'r'), api: 'openSync' });
    const fd = originalOpenSync.apply(this, arguments);
    if (watched && fd != null) syncFds.set(fd, resolved);
    return fd;
  };

  const originalReadSync = fs.readSync;
  fs.readSync = function probedReadSync(fd, ...rest) {
    const resolved = syncFds.get(fd);
    const result = originalReadSync.call(this, fd, ...rest);
    const bytes = typeof result === 'number' ? result : Number(result?.bytesRead || 0);
    if (resolved && bytes > 0) {
      writeLog({ kind: 'read', path: resolved, bytes, api: 'readSync' });
    }
    return result;
  };

  const originalCloseSync = fs.closeSync;
  fs.closeSync = function probedCloseSync(fd, ...rest) {
    const resolved = syncFds.get(fd);
    const result = originalCloseSync.call(this, fd, ...rest);
    if (resolved) syncFds.delete(fd);
    return result;
  };

  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function probedReadFileSync(target, ...rest) {
    const raw = typeof target === 'string' ? target : target instanceof URL ? fileURLToPath(target) : null;
    const resolved = raw ? path.resolve(raw) : null;
    const watched = resolved ? isWatched(resolved) : false;
    if (watched) writeLog({ kind: 'open', path: resolved, flags: 'readFileSync', api: 'readFileSync' });
    const result = originalReadFileSync.apply(this, arguments);
    if (watched && result) {
      const bytes = Buffer.isBuffer(result) ? result.length : Buffer.byteLength(String(result));
      if (bytes > 0) writeLog({ kind: 'read', path: resolved, bytes, api: 'readFileSync' });
    }
    return result;
  };

  syncBuiltinESMExports();
}

// ---------------------------------------------------------------------------
// diagnostics_channel 'pi-forge:win-read' subscription (Koffi handle reads)
// ---------------------------------------------------------------------------
// The Windows accelerated reader reads file handles through Koffi, bypassing
// the fs module entirely; the Forge engine publishes those accesses on the
// diagnostics channel with messages shaped
//   { type:'open-start'|'open-end'|'read-start'|'read-end'|'close',
//     path, ok?: boolean, bytes?: number }
// This probe subscribes in EVERY thread (workers included):
//  - main thread: events join the shared buffered log, tagged channel: true;
//  - worker threads: NO shared-log writes (mixing/timing pollution); events
//    accumulate in a per-thread aggregate exported on the thread's global so
//    driver/tool code running inside the worker could merge it, and a module
//    -level counter keeps the lifetime totals.
function subscribeWinReadChannel({ enabled, mainThread, threadId, onEvent, isWatched } = {}) {
  if (enabled === false) return null;
  const WIN_READ_CHANNEL = 'pi-forge:win-read';
  const aggregate = { openStart: 0, openEnd: 0, readStart: 0, readEnd: 0, close: 0, bytes: 0, errors: 0, files: new Set(), okTrue: 0, okFalse: 0 };
  const TYPE_KEYS = {
    'open-start': 'openStart',
    'open-end': 'openEnd',
    'read-start': 'readStart',
    'read-end': 'readEnd',
    close: 'close',
  };
  try {
    const channel = dc.channel(WIN_READ_CHANNEL);
    const handler = message => {
      if (!message || typeof message !== 'object') return;
      const type = String(message.type || '');
      const key = TYPE_KEYS[type];
      if (!key) return;
      const resolved = typeof message.path === 'string' ? path.resolve(message.path) : undefined;
      if (isWatched && resolved && !isWatched(resolved)) return;
      aggregate[key]++;
      if (typeof message.bytes === 'number' && type === 'read-end') aggregate.bytes += message.bytes;
      if (message.ok === true) aggregate.okTrue++;
      if (message.ok === false) aggregate.okFalse++;
      if (resolved) aggregate.files.add(resolved);
      if (mainThread && typeof onEvent === 'function') {
        onEvent({ kind: 'win-read', type, path: resolved, bytes: message.bytes, ok: message.ok, channelThread: 0 });
      }
    };
    channel.subscribe(handler);
  } catch {
    aggregate.errors++;
  }
  globalThis.__benchWinReadAggregate = aggregate;
  globalThis.__benchWinReadThreadId = threadId;
  return aggregate;
}
