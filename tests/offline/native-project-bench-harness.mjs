// Real isolated Pi RPC session harness and direct ripgrep runner for the
// three-way native project search benchmark. It reuses the existing offline
// scripted provider/observer/probe preload and keeps one Pi process alive per
// (engine, query), so measured rounds can be alternated across sources.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv } from './hardened-env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../..');
export const defaultPi = process.env.PI_CMD || path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi.cmd');
export const providerExtension = path.join(here, 'shell-search-bench-provider.js');
export const observerExtension = path.join(here, 'shell-search-bench-observer.js');
export const benchProbePreload = path.join(here, 'native-project-bench-probe.mjs');
const networkGuard = path.join(here, 'network-guard.cjs');
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_SEARCH_OUTPUT_BYTES = 256 * 1024;
export const GIT_EXCLUSION_GLOB = '--glob=!**/.git/**';

export const installed050Extension = process.env.PI_FORGE_050_EXTENSION
  || path.join(os.homedir(), '.pi', 'agent', 'npm', 'node_modules', 'pi-forge-harness', 'dist', 'index.js');
export const newDistExtension = process.env.PI_FORGE_NEW_EXTENSION
  || path.join(repoRoot, 'dist', 'index.js');

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Nearest-rank percentile: rank = ceil(p/100 * n), 1-based. */
export function nearestRankPercentile(values, percentile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

export function summarizeDurations(values) {
  return {
    count: values.length,
    minMs: values.length ? Math.min(...values) : null,
    medianMs: median(values),
    p95Ms: nearestRankPercentile(values, 95),
    maxMs: values.length ? Math.max(...values) : null,
    valuesMs: values.slice(),
  };
}

function normalizePath(value) {
  return String(value || '').replaceAll('\\', '/').replace(/^\.\//, '');
}

function isSearchCommand(command) {
  return /^(rg|fd)(\.exe)?$/i.test(path.basename(String(command || '')));
}

export function textOfTool(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  const content = result.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : part?.text ?? JSON.stringify(part))).join('\n');
  }
  return JSON.stringify(result);
}

function truncateText(text, max = 4096) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[bench truncated ${text.length - max} chars]`;
}

function uniqueSortedPaths(entries) {
  return [...new Set(entries.map(entry => entry.path))].sort();
}

function normalizeEntryText(text) {
  if (typeof text !== 'string') return undefined;
  return text.replace(/\r?\n$/, '');
}

function sortedEntries(entries) {
  return [...(entries || [])].sort((a, b) => {
    if (a.path < b.path) return -1;
    if (a.path > b.path) return 1;
    return (a.line || 0) - (b.line || 0);
  });
}

function contentDigestOf(entries) {
  return sha256(sortedEntries(entries)
    .map(entry => `${entry.path}:${entry.line}:${normalizeEntryText(entry.text) ?? ''}`)
    .join('\n'));
}

function detailsOutputEntries(output, toolName) {
  const entries = [];
  const paths = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (toolName === 'grep') {
      const entry = item.entry && typeof item.entry === 'object' ? item.entry : item;
      const p = entry.path ?? item.path;
      if (typeof p !== 'string') continue;
      const line = Number(item.line);
      entries.push({
        path: normalizePath(p),
        line: Number.isFinite(line) ? line : 0,
        text: normalizeEntryText(typeof item.text === 'string' ? item.text : undefined),
      });
    } else {
      const p = item.path ?? item.entry?.path;
      if (typeof p !== 'string') continue;
      paths.push(normalizePath(p));
      entries.push({ path: normalizePath(p), line: 0 });
    }
  }
  if (toolName === 'find') {
    const unique = [...new Set(paths)];
    return { entries: unique.map(p => ({ path: p, line: 0 })), paths: unique };
  }
  return { entries, paths: uniqueSortedPaths(entries) };
}

function parseForgeGrepText(text) {
  const entries = [];
  let current = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const raw = rawLine.replace(/\r$/, '');
    const line = raw.trimEnd();
    if (!line) continue;
    if (/\(forge search:\s/.test(line)) continue;
    if (/^Found \d+/.test(line) || /^No matches found/i.test(line) || /^partial:|^completed:|^timeout:|^cancelled:|^failed:|^unconfirmed|^0 results retained/i.test(line)) continue;
    if (/^Narrow the directory|^skipped target:|^\[/.test(line)) continue;
    const m = /^\s+(Line|Context)\s+(\d+): (.*)$/.exec(raw);
    if (m && current) {
      if (m[1] === 'Line') entries.push({ path: current, line: Number(m[2]), text: m[3] });
      continue;
    }
    const header = /^\s*(\S.*):\s*$/.exec(raw);
    if (header && !/^Found/.test(line)) {
      current = normalizePath(header[1]);
    }
  }
  return entries;
}

function parseForgeFindText(text) {
  const paths = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^Found \d+/.test(line) || /^No files found/i.test(line)) continue;
    if (/^(partial:|completed:|timeout:|cancelled:|failed:|unconfirmed|0 results retained)/i.test(line)) continue;
    if (/^Narrow the directory|^skipped target:/.test(line)) continue;
    if (line.startsWith('[') || line.startsWith('(')) continue;
    if (/^\s/.test(rawLine)) continue;
    if (/\(forge search:\s/.test(line)) continue;
    paths.push(normalizePath(line));
  }
  return [...new Set(paths)];
}

function parseNativeGrepText(text) {
  const entries = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || line.startsWith('[')) continue;
    // Pi's native grep formatter inserts exactly one separator space after
    // "<path>:<line>:"; preserve any further leading spaces as line content.
    const match = /^(.+?):(\d+): (.*)$/.exec(line);
    if (!match) continue;
    entries.push({ path: normalizePath(match[1]), line: Number(match[2]), text: match[3] });
  }
  return entries;
}

function parseNativeFindText(text) {
  const paths = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '');
    if (!line || /^\s/.test(line)) continue;
    if (line.startsWith('[') || line.startsWith('(')) continue;
    if (/^No files found/i.test(line)) continue;
    paths.push(normalizePath(line));
  }
  return [...new Set(paths)];
}

function rawDetailsSummary(details) {
  if (!details || typeof details !== 'object') return null;
  try {
    return JSON.parse(JSON.stringify(details, (key, value) => (key === 'output' ? undefined : value)));
  } catch {
    return null;
  }
}

export function parseToolResult(endRecord, toolName) {
  const raw = endRecord?.result;
  const text = textOfTool(raw);
  const details = raw && typeof raw === 'object' ? raw.details ?? null : null;
  const rawDetails = rawDetailsSummary(details);
  const output = details && Array.isArray(details.output) ? details.output : null;
  let entries = [];
  let paths = [];
  if (output) {
    const fromOutput = detailsOutputEntries(output, toolName);
    entries = fromOutput.entries;
    paths = fromOutput.paths;
  }
  if (entries.length === 0 && paths.length === 0) {
    if (toolName === 'grep') {
      if (details && typeof details.engine === 'string') entries = parseForgeGrepText(text);
      else entries = parseNativeGrepText(text);
      paths = uniqueSortedPaths(entries);
    } else if (details && typeof details.engine === 'string') {
      paths = parseForgeFindText(text);
      entries = paths.map(p => ({ path: p, line: 0 }));
    } else {
      paths = parseNativeFindText(text);
      entries = paths.map(p => ({ path: p, line: 0 }));
    }
  }
  // Forge output entries can contain repeated file/line entries only once; keep as-is.
  let matchCount;
  if (toolName === 'grep' && details && typeof details.matches === 'number') matchCount = details.matches;
  else if (toolName === 'find' && details && typeof details.count === 'number') matchCount = details.count;
  else matchCount = entries.length;
  const isError = endRecord?.isError === true;
  const complete = details && typeof details.complete === 'boolean' ? details.complete : undefined;
  const truncated = details && typeof details.truncated === 'boolean' ? details.truncated : undefined;
  const nested = rawDetails && typeof rawDetails.metadata === 'object' ? rawDetails.metadata : null;
  const fastPathSource = nested || rawDetails || null;
  const fastPathStatsSource = fastPathSource?.fastPathStats ?? rawDetails?.metadata?.fastPathStats ?? null;
  const fastPathStats = fastPathStatsSource && typeof fastPathStatsSource === 'object'
    ? {
      readFiles: Number.isFinite(Number(fastPathStatsSource.readFiles)) ? Number(fastPathStatsSource.readFiles) : null,
      readBytes: Number.isFinite(Number(fastPathStatsSource.readBytes)) ? Number(fastPathStatsSource.readBytes) : null,
      raw: fastPathStatsSource,
    }
    : null;
  return {
    text,
    textBytes: Buffer.byteLength(text),
    textSha256: sha256(Buffer.from(text, 'utf8')),
    details: rawDetails,
    rawDetails,
    matchCount,
    paths,
    entries,
    isError,
    complete,
    truncated,
    status: typeof details?.status === 'string' ? details.status : undefined,
    reason: typeof details?.reason === 'string' ? details.reason : undefined,
    engine: typeof details?.engine === 'string' ? details.engine : undefined,
    fastPath: typeof fastPathSource?.fastPath === 'string' ? fastPathSource.fastPath : (rawDetails?.fastPath ?? null),
    fastPathReason: typeof fastPathSource?.fastPathReason === 'string' ? fastPathSource.fastPathReason : (rawDetails?.fastPathReason ?? null),
    fastPathStats,
    nativeSearchStarts: details?.nativeSearchStarts,
    visited: details?.visited,
    scanned: details?.scanned,
    read: details?.read,
    native: typeof details?.native === 'boolean' ? details.native : undefined,
    fallbackReason: typeof details?.fallbackReason === 'string' ? details.fallbackReason : null,
    skippedReasons: details?.skippedReasons && typeof details.skippedReasons === 'object' ? details.skippedReasons : null,
    outputBytes: typeof details?.outputBytes === 'number'
      ? details.outputBytes
      : Buffer.byteLength(text),
  };
}

export function aggregateProbe(events) {
  const spawns = events.filter(event => event.kind === 'spawn');
  const opens = events.filter(event => event.kind === 'open');
  const reads = events.filter(event => event.kind === 'read');
  const lists = events.filter(event => event.kind === 'list');
  const winReadEvents = events.filter(event => event.kind === 'win-read');
  const workerSummaries = events.filter(event => event.kind === 'worker-summary');
  const contentReadFiles = [...new Set(reads.map(event => String(event.path || '')))].sort();
  const ignoreNames = new Set(['.gitignore', '.ignore', '.rgignore']);
  const candidateBodyReadFiles = contentReadFiles.filter(file => !ignoreNames.has(path.basename(file).toLowerCase()));
  const searchSpawns = spawns.filter(event => isSearchCommand(event.command));

  // Main-thread + worker-thread Koffi diagnostics_channel accounting. Worker
  // events are delta summaries from separate probe.worker-<tid>.jsonl files.
  const winRead = { events: winReadEvents.length, workerSummaries: workerSummaries.length, openStart: 0, openEnd: 0, readStart: 0, readEnd: 0, close: 0, bytes: 0, files: new Set(), workerFiles: 0, okFalse: 0 };
  const WIN_KEYS = { 'open-start': 'openStart', 'open-end': 'openEnd', 'read-start': 'readStart', 'read-end': 'readEnd', close: 'close' };
  for (const event of winReadEvents) {
    const key = WIN_KEYS[event.type];
    if (key) winRead[key]++;
    if (event.type === 'read-end' && Number.isFinite(Number(event.bytes))) winRead.bytes += Number(event.bytes);
    if (event.ok === false) winRead.okFalse++;
    if (event.path) winRead.files.add(String(event.path));
  }
  const workerProbe = {
    summaries: workerSummaries.length, openOps: 0, readOps: 0, bytesRead: 0,
    readFiles: 0, candidateBodyReadCount: 0, candidateBodyReadSample: [],
    listOps: 0, listedEntries: 0, spawnCount: 0,
    winRead: { openStart: 0, openEnd: 0, readStart: 0, readEnd: 0, close: 0, bytes: 0, files: 0, okFalse: 0 },
  };
  const workerSampleSet = new Set();
  for (const summary of workerSummaries) {
    for (const key of ['openOps', 'readOps', 'bytesRead', 'readFiles', 'candidateBodyReadCount', 'listOps', 'listedEntries', 'spawnCount']) {
      workerProbe[key] += Number(summary[key]) || 0;
    }
    for (const sample of Array.isArray(summary.readFileSample) ? summary.readFileSample : []) workerSampleSet.add(String(sample));
    const win = summary.winRead || {};
    for (const key of ['openStart', 'openEnd', 'readStart', 'readEnd', 'close', 'bytes', 'files', 'okFalse']) {
      workerProbe.winRead[key] += Number(win[key]) || 0;
    }
    for (const key of ['openStart', 'openEnd', 'readStart', 'readEnd', 'close', 'bytes', 'okFalse']) {
      winRead[key] += Number(win[key]) || 0;
    }
    winRead.workerFiles += Number(win.files) || 0;
  }
  workerProbe.candidateBodyReadSample = [...workerSampleSet].slice(0, 12);
  winRead.files = winRead.files.size;

  return {
    nativeSearchStarts: events.filter(event => event.kind === 'rg-starts').reduce((total, event) => total + event.starts, 0) || null,
    spawns: spawns.map(event => ({ command: event.command, args: event.args || [], cwd: event.cwd, sync: event.sync === true })),
    allSpawnCount: spawns.length + workerProbe.spawnCount,
    searchProcessCount: searchSpawns.length,
    opens: opens.map(event => ({ path: event.path, flags: event.flags })),
    contentReadFiles,
    contentReadCount: contentReadFiles.length,
    candidateBodyReadFiles,
    candidateBodyReadCount: candidateBodyReadFiles.length,
    readOps: reads.length,
    bytesRead: reads.reduce((sum, event) => sum + (Number(event.bytes) || 0), 0),
    listEvents: lists.map(event => ({ path: event.path, entries: Number(event.entries) || 0, api: event.api, complete: event.complete })),
    listedEntries: lists.reduce((sum, event) => sum + (Number(event.entries) || 0), 0),
    winRead,
    workerProbe,
  };
}

class JsonlTail {
  constructor(file) {
    this.file = file;
    this.offset = 0;
    this.tail = '';
    this.decoder = new StringDecoder('utf8');
  }
  readNew() {
    if (!existsSync(this.file)) return [];
    let fd;
    try {
      const stat = statSync(this.file).size;
      if (stat < this.offset) {
        this.offset = 0;
        this.tail = '';
        this.decoder = new StringDecoder('utf8');
      }
      if (stat === this.offset) return [];
      const size = stat - this.offset;
      const buffer = Buffer.allocUnsafe(size);
      fd = openSync(this.file, 'r');
      let read = 0;
      while (read < size) {
        const count = readSync(fd, buffer, read, size - read, this.offset + read);
        if (count <= 0) break;
        read += count;
      }
      this.offset += read;
      const text = this.tail + this.decoder.write(buffer.subarray(0, read));
      const lines = text.split('\n');
      this.tail = lines.pop() ?? '';
      const rows = [];
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try { rows.push(JSON.parse(line)); } catch { /* torn line */ }
      }
      return rows;
    } catch {
      return [];
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
}

function quoteCmd(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

export function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }
  } catch { /* best effort */ }
}

function readJsonlFile(file) {
  if (!file || !existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed)); } catch { /* ignore torn line */ }
  }
  return rows;
}

export class PiBenchSession {
  constructor(options) {
    const {
      engine,
      extensionPath = null,
      cwd,
      watchRoots = [cwd],
      cellRoot,
      toolName,
      args,
      rounds,
      pi = defaultPi,
      label = engine,
      confirmPolicy = () => false,
      timeoutMsDefault = 90_000,
      cleanupCwdPi = false,
      fastDisabled = false,
      extraEnv = null,
    } = options;
    if (!['forge', 'native'].includes(engine)) throw new Error(`unsupported engine: ${engine}`);
    this.engine = engine;
    this.fastDisabled = fastDisabled === true;
    this.extraEnv = extraEnv && typeof extraEnv === 'object' ? extraEnv : null;
    this.extensionPath = extensionPath;
    this.cwd = cwd;
    this.watchRoots = watchRoots;
    this.cellRoot = cellRoot;
    this.toolName = toolName;
    this.args = args;
    this.rounds = rounds;
    this.pi = pi;
    this.label = label;
    this.confirmPolicy = confirmPolicy;
    this.timeoutMsDefault = timeoutMsDefault;
    this.cleanupCwdPi = cleanupCwdPi;
    this.records = [];
    this.turnRecords = [];
    this.currentTurn = null;
    this.stderr = '';
    this.buffer = '';
    this.exit = null;
    this.timedOut = false;
    this.started = false;
    this.stopped = false;
    this.observerAll = [];
    this.observerReader = new JsonlTail(path.join(cellRoot, 'events.jsonl'));
    this.probeReader = new JsonlTail(path.join(cellRoot, 'probe.jsonl'));
    this.workerProbeReaders = new Map();
    this.allConfirms = [];
  }

  async start() {
    if (this.started) return this;
    mkdirSync(this.cellRoot, { recursive: true });
    mkdirSync(this.cwd, { recursive: true });
    const isolated = createIsolatedEnv(this.cellRoot);
    const probeLog = path.join(this.cellRoot, 'probe.jsonl');
    const eventLog = path.join(this.cellRoot, 'events.jsonl');
    const providerLog = path.join(this.cellRoot, 'provider.jsonl');
    const scriptPath = path.join(this.cellRoot, 'script.json');
    const stderrPath = path.join(this.cellRoot, 'stderr.log');
    const roundCalls = Array.from({ length: this.rounds }, () => ({ toolName: this.toolName, args: this.args }));
    const providerScript = [];
    for (const call of roundCalls) {
      providerScript.push(call);
      providerScript.push({});
    }
    writeFileSync(scriptPath, JSON.stringify(providerScript, null, 2) + '\n');
    writeFileSync(probeLog, '');
    for (const name of readdirSync(this.cellRoot)) {
      if (name.startsWith('probe.jsonl.worker-')) {
        try { rmSync(path.join(this.cellRoot, name), { force: true }); } catch { /* fixture-owned */ }
      }
    }
    writeFileSync(eventLog, '');
    writeFileSync(providerLog, '');
    this.probeLog = probeLog;
    this.eventLog = eventLog;
    this.providerLog = providerLog;
    this.stderrPath = stderrPath;
    this.scriptPath = scriptPath;
    this.networkLog = isolated.networkLog;

    const nodeOptions = `--require=${quoteCmd(networkGuard.replaceAll('\\', '/'))} --require=${quoteCmd(benchProbePreload.replaceAll('\\', '/'))}`;
    const env = {
      ...isolated.env,
      ...(this.extraEnv || {}),
      SHELL_BENCH_PROBE_LOG: probeLog,
      SHELL_BENCH_EVENT_LOG: eventLog,
      SHELL_BENCH_PROVIDER_LOG: providerLog,
      NATIVE_PROJECT_BENCH_LARGE_CONTEXT: '1',
      SHELL_BENCH_TOOL_SCRIPT: scriptPath,
      SHELL_BENCH_WATCH_ROOTS: JSON.stringify(this.watchRoots.map(root => path.resolve(root))),
      SHELL_BENCH_SLOW_READ_MS: '0',
      NODE_OPTIONS: nodeOptions,
    };
    // Default benchmark runs leave PI_FORGE_SEARCH_FAST unset (fast path is
    // enabled by default); --fast-disabled sets the documented kill switch.
    if (this.fastDisabled) env.PI_FORGE_SEARCH_FAST = '0';
    else delete env.PI_FORGE_SEARCH_FAST;
    this.fastEnv = env.PI_FORGE_SEARCH_FAST ?? null;
    this.probeScope = 'main+worker-probe';
    const args = [
      '--mode', 'rpc',
      '--session-id', `nbench-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      '--offline',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--no-context-files',
      '--provider', 'bench-script',
      '--model', 'script',
      '--extension', providerExtension,
      '--extension', observerExtension,
    ];
    if (this.engine === 'forge') {
      args.push('--no-builtin-tools', '--extension', this.extensionPath);
    } else {
      args.push('--tools', this.toolName);
    }
    const quoted = [this.pi, ...args].map(quoteCmd).join(' ');
    this.child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    this.exitedPromise = new Promise(resolve => {
      this.child.on('exit', (code, signal) => {
        this.exit = { code, signal, at: Date.now() };
        if (this.currentTurn && !this.currentTurn.settled) {
          this.rejectTurn(Object.assign(new Error(`${this.label}: Pi exited code=${code} signal=${signal}`), { code: 'PI_EXIT' }));
        }
        resolve(this.exit);
      });
      this.child.on('error', error => {
        this.stderr += `\nSPAWN_ERROR:${error?.stack || error}`;
        this.exit = this.exit || { code: -1, signal: 'spawn-error', at: Date.now() };
        this.rejectTurn(Object.assign(new Error(`${this.label}: spawn error ${error?.message || error}`), { code: 'SPAWN_ERROR' }));
        resolve(this.exit);
      });
    });
    this.child.stdout.on('data', chunk => this.onStdout(chunk));
    this.child.stderr.on('data', chunk => { this.stderr += chunk.toString(); });
    this.started = true;
    return this;
  }

  rejectTurn(error) {
    const turn = this.currentTurn;
    if (!turn) return;
    if (turn.timer) clearTimeout(turn.timer);
    if (!turn.rejected) {
      turn.rejected = true;
      turn.reject(error);
    }
  }

  onStdout(chunk) {
    this.buffer += chunk.toString();
    let index;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const raw = this.buffer.slice(0, index).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!raw) continue;
      let event;
      try { event = JSON.parse(raw); } catch {
        this.stderr += `\nINVALID_RPC_LINE:${raw}`;
        continue;
      }
      event._receivedAt = Date.now();
      this.records.push(event);
      const turn = this.currentTurn;
      if (turn) turn.records.push(event);
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        let confirmed = false;
        const startedAt = Date.now();
        try { confirmed = Boolean(this.confirmPolicy(event)); } catch (error) {
          this.stderr += `\nCONFIRM_POLICY_ERROR:${error?.stack || error}`;
        }
        const waitMs = Date.now() - startedAt;
        const record = { id: event.id, title: event.title, message: event.message, confirmed, waitMs, at: Date.now() };
        this.allConfirms.push(record);
        if (turn) {
          turn.confirms.push(record);
          turn.confirmWaitMs += waitMs;
        }
        try {
          this.child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed }) + '\n');
        } catch { /* process closing */ }
      }
      if (event.type === 'response' && turn && event.id === turn.id) {
        turn.response = event;
        if (event.success === false) {
          this.rejectTurn(Object.assign(new Error(`${this.label}: prompt rejected: ${event.error || 'unknown'}`), { code: 'PROMPT_REJECTED', records: turn.records }));
        }
      }
      if (event.type === 'agent_settled' && turn) {
        turn.settled = true;
        if (turn.timer) clearTimeout(turn.timer);
        if (!turn.rejected) turn.resolve();
      }
    }
  }

  async runRound(roundIndex, { timeoutMs = this.timeoutMsDefault, prompt } = {}) {
    if (!this.started || this.stopped) throw new Error(`${this.label}: session not started`);
    if (this.exit) throw Object.assign(new Error(`${this.label}: Pi already exited`), { code: 'PI_EXIT', exit: this.exit });
    if (this.currentTurn) throw new Error(`${this.label}: previous round still active`);
    const id = `round-${roundIndex}`;
    let resolveTurn;
    let rejectTurn;
    const promise = new Promise((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });
    const turn = {
      id,
      index: roundIndex,
      startedAt: Date.now(),
      records: [],
      confirms: [],
      confirmWaitMs: 0,
      response: null,
      settled: false,
      rejected: false,
      resolve: resolveTurn,
      reject: rejectTurn,
      timer: null,
    };
    this.currentTurn = turn;
    turn.timer = setTimeout(() => {
      this.timedOut = true;
      killTree(this.child);
      this.rejectTurn(Object.assign(new Error(`${this.label}: round timeout after ${timeoutMs}ms`), { code: 'BENCH_TIMEOUT', records: turn.records, confirms: turn.confirms }));
    }, timeoutMs);
    const message = prompt || `Run benchmark tool round ${roundIndex + 1} for ${this.toolName}.`;
    try {
      this.child.stdin.write(JSON.stringify({ id, type: 'prompt', message }) + '\n');
      await promise;
    } catch (error) {
      if (this.currentTurn === turn) this.currentTurn = null;
      error.records = error.records || turn.records;
      error.confirms = error.confirms || turn.confirms;
      error.stderr = this.stderr.slice(-4000);
      throw error;
    }
    const settledAt = Date.now();
    // Give the observer/probe preload a tick to finish synchronous flush visibility.
    await new Promise(resolve => setTimeout(resolve, 8));
    const observerNew = this.observerReader.readNew();
    this.observerAll.push(...observerNew);
    const probeNew = this.probeReader.readNew();
    const workerProbeNew = this.readWorkerProbeNew();
    if (this.currentTurn === turn) this.currentTurn = null;
    const endRecord = [...turn.records].reverse().find(record => record.type === 'tool_execution_end');
    if (!endRecord) {
      const error = Object.assign(new Error(`${this.label}: round ${roundIndex} produced no tool_execution_end; response=${JSON.stringify(turn.response)} stderr=${this.stderr.slice(-1000)}`), {
        code: 'NO_TOOL_RUN',
        records: turn.records,
        stderr: this.stderr.slice(-4000),
      });
      throw error;
    }
    const toolCallId = endRecord.toolCallId;
    const startEvent = observerNew.find(event => event.kind === 'tool_start' && event.toolCallId === toolCallId)
      || this.observerAll.find(event => event.kind === 'tool_start' && event.toolCallId === toolCallId);
    const endEvent = observerNew.find(event => event.kind === 'tool_end' && event.toolCallId === toolCallId)
      || this.observerAll.find(event => event.kind === 'tool_end' && event.toolCallId === toolCallId);
    const startAt = startEvent?.at;
    const endAt = endEvent?.at;
    const probeEvents = typeof startAt === 'number' && typeof endAt === 'number'
      ? probeNew.filter(event => typeof event.at === 'number' && event.at >= startAt - 2 && event.at <= endAt + 2)
      : [];
    // Worker lines are separate delta summaries emitted at task boundaries;
    // they are new since the previous round read, so no shared log is mixed.
    const allProbeEvents = [...probeEvents, ...workerProbeNew];
    const durationMs = Number.isFinite(endRecord.durationMs)
      ? endRecord.durationMs
      : (typeof startAt === 'number' && typeof endAt === 'number' ? endAt - startAt : null);
    const result = parseToolResult(endRecord, this.toolName);
    return {
      round: roundIndex,
      toolName: endRecord.toolName || this.toolName,
      expectedToolName: this.toolName,
      args: this.args,
      toolCallId,
      isError: endRecord.isError === true,
      durationMs,
      observerDurationMs: typeof startAt === 'number' && typeof endAt === 'number' ? endAt - startAt : null,
      turnMs: settledAt - turn.startedAt,
      manualWaitMs: turn.confirmWaitMs,
      confirms: turn.confirms,
      result,
      probe: { ...aggregateProbe(allProbeEvents), probeScope: this.probeScope },
      probeScope: this.probeScope,
      response: turn.response,
      toolStartAt: startAt ?? null,
      toolEndAt: endAt ?? null,
    };
  }

  readWorkerProbeNew() {
    const rows = [];
    if (!this.cellRoot || !existsSync(this.cellRoot)) return rows;
    let names = [];
    try { names = readdirSync(this.cellRoot); } catch { return rows; }
    for (const name of names) {
      if (!name.startsWith('probe.jsonl.worker-')) continue;
      let reader = this.workerProbeReaders.get(name);
      if (!reader) {
        reader = new JsonlTail(path.join(this.cellRoot, name));
        this.workerProbeReaders.set(name, reader);
      }
      rows.push(...reader.readNew());
    }
    return rows;
  }

  async stop() {
    if (!this.started || this.stopped) return this.stopResult();
    this.stopped = true;
    try { this.child.stdin.end(); } catch { /* already closed */ }
    if (!this.exit) {
      await Promise.race([
        this.exitedPromise,
        new Promise(resolve => setTimeout(resolve, 8000)),
      ]);
    }
    if (!this.exit) {
      killTree(this.child);
      await Promise.race([this.exitedPromise, new Promise(resolve => setTimeout(resolve, 3000))]);
    }
    try { writeFileSync(this.stderrPath, this.stderr); } catch { /* best effort */ }
    if (this.cleanupCwdPi) {
      try { rmSync(path.join(this.cwd, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
    }
    return this.stopResult();
  }

  stopResult() {
    return {
      label: this.label,
      engine: this.engine,
      extensionPath: this.engine === 'forge' ? this.extensionPath : null,
      cwd: this.cwd,
      cellRoot: this.cellRoot,
      exit: this.exit,
      stderr: this.stderr.slice(-4000),
      confirms: this.allConfirms,
      networkEvents: readJsonlFile(this.networkLog),
      providerStreams: readJsonlFile(this.providerLog).length,
      timedOut: this.timedOut,
      probeScope: this.probeScope,
      fastEnv: this.fastEnv,
      fastDisabled: this.fastDisabled,
    };
  }
}

// ---------------------------------------------------------------------------
// Direct ripgrep reference runner (startup to exit, consuming full output)
// ---------------------------------------------------------------------------
let cachedRgPath;
export function resolveRgPath() {
  if (cachedRgPath !== undefined) return cachedRgPath;
  if (process.env.RG_PATH && existsSync(process.env.RG_PATH)) {
    cachedRgPath = process.env.RG_PATH;
    return cachedRgPath;
  }
  try {
    const result = spawnSync('where.exe', ['rg.exe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (result.status === 0) {
      const found = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)[0];
      if (found) {
        cachedRgPath = found;
        return cachedRgPath;
      }
    }
  } catch { /* fall through */ }
  cachedRgPath = null;
  return cachedRgPath;
}

export function rgVersion(rgPath = resolveRgPath()) {
  if (!rgPath) return null;
  try {
    const result = spawnSync(rgPath, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return (result.stdout || result.stderr || '').split(/\r?\n/).find(Boolean)?.trim() || null;
  } catch {
    return null;
  }
}

function applyDirectScopeFlags(out, args) {
  // Forge ordinary search defaults: hidden=true, follow=true (native rg runs
  // only after the host proves the tree is link-free, so --follow is a no-op
  // on these link-free fixtures); there is no fixed 8 MiB size skip. Ignore
  // discovery flags mirror the native path, and .git is always excluded.
  if (args.hidden !== false) out.push('--hidden');
  if (args.follow !== false) out.push('--follow');
  out.push('--no-require-git', '--no-ignore-exclude');
  out.push(GIT_EXCLUSION_GLOB);
}

export function buildDirectRgArgs(toolName, args) {
  if (toolName === 'grep') {
    const out = ['--no-config', '--line-number', '--no-heading', '--color=never', '--with-filename'];
    applyDirectScopeFlags(out, args);
    if (args.literal === true) out.push('--fixed-strings');
    if (args.ignoreCase === true) out.push('--ignore-case');
    if (args.glob) out.push('--glob', String(args.glob));
    out.push('-e', String(args.pattern));
    out.push(String(args.path || '.'));
    return out;
  }
  const out = ['--no-config', '--color=never', '--files', '--no-ignore'];
  applyDirectScopeFlags(out, args);
  const glob = args.glob || args.pattern;
  if (glob) out.push('--glob', String(glob));
  out.push(String(args.path || '.'));
  return out;
}

function parseDirectOutput(toolName, stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(line => line.length > 0);
  if (toolName === 'grep') {
    const entries = [];
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      // Direct rg prints "<path>:<line>:<content>" with no separator space;
      // capture the content verbatim (including any leading spaces).
      const match = /^(.+?):(\d+):(.*)$/.exec(line);
      if (!match) continue;
      entries.push({ path: normalizePath(match[1]), line: Number(match[2]), text: match[3] });
    }
    return { entries, paths: uniqueSortedPaths(entries), matchCount: entries.length };
  }
  const paths = [...new Set(lines.map(line => normalizePath(line.replace(/\r$/, ''))))];
  return { entries: paths.map(p => ({ path: p, line: 0 })), paths, matchCount: paths.length };
}

export async function runDirectRg({
  cwd,
  toolName,
  args,
  timeoutMs = 90_000,
  label = 'rg-direct',
  rgPath = resolveRgPath(),
}) {
  if (!rgPath) {
    return {
      durationMs: null,
      isError: true,
      timedOut: false,
      error: 'rg-not-found',
      result: {
        text: '', textBytes: 0, textSha256: sha256(Buffer.from('')), details: null, rawDetails: null,
        matchCount: 0, paths: [], entries: [], isError: true, complete: false, truncated: false, outputBytes: 0,
      },
      entries: [],
      paths: [],
      probe: { spawns: [], allSpawnCount: 0, searchProcessCount: 0, opens: [], contentReadFiles: [], contentReadCount: null, candidateBodyReadFiles: [], candidateBodyReadCount: null, readOps: null, bytesRead: null, listEvents: [], listedEntries: null },
      rgPath: null, rgArgs: buildDirectRgArgs(toolName, args),
      stdoutBytes: 0, stderr: 'rg not found',
      label,
    };
  }
  const rgArgs = buildDirectRgArgs(toolName, args);
  const started = performance.now();
  const child = spawn(rgPath, rgArgs, {
    cwd,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const chunks = [];
  const errChunks = [];
  let timedOut = false;
  const exitPromise = new Promise(resolve => {
    child.on('error', error => resolve({ code: -1, signal: null, error: error.message }));
    child.on('close', (code, signal) => resolve({ code, signal, error: null }));
  });
  child.stdout.on('data', chunk => chunks.push(chunk));
  child.stderr.on('data', chunk => errChunks.push(chunk));
  let timer;
  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      resolve({ code: null, signal: 'timeout', error: null });
    }, timeoutMs);
  });
  const closed = await Promise.race([exitPromise, timeoutPromise]);
  clearTimeout(timer);
  const durationMs = performance.now() - started;
  const stdoutBuffer = Buffer.concat(chunks);
  const stderrText = Buffer.concat(errChunks).toString('utf8');
  const stdout = stdoutBuffer.toString('utf8');
  const parsed = parseDirectOutput(toolName, stdout);
  const exitCode = closed.code;
  const isError = timedOut || closed.error != null || (toolName === 'grep' ? ![0, 1].includes(exitCode) : exitCode !== 0);
  const complete = !isError && stderrText.trim() === '' && !timedOut;
  const result = {
    text: stdout,
    textBytes: stdoutBuffer.length,
    textSha256: sha256(stdoutBuffer),
    details: null,
    rawDetails: { complete, truncated: !complete, exitCode, signal: closed.signal, timedOut, stderr: stderrText.slice(0, 500) },
    matchCount: parsed.matchCount,
    paths: parsed.paths,
    entries: parsed.entries,
    isError,
    complete,
    truncated: !complete,
    status: complete ? 'completed' : (timedOut ? 'timeout' : 'failed'),
    outputBytes: stdoutBuffer.length,
  };
  return {
    label,
    toolName,
    args,
    rgPath,
    rgArgs,
    durationMs,
    isError,
    timedOut,
    exitCode,
    signal: closed.signal,
    error: closed.error,
    stderr: stderrText,
    stdoutBytes: stdoutBuffer.length,
    result,
    entries: parsed.entries,
    paths: parsed.paths,
    probe: {
      spawns: [{ command: path.basename(rgPath), args: rgArgs, cwd, sync: false }],
      allSpawnCount: 1,
      searchProcessCount: 1,
      opens: [],
      contentReadFiles: [],
      contentReadCount: null,
      candidateBodyReadFiles: [],
      candidateBodyReadCount: null,
      readOps: null,
      bytesRead: null,
      listEvents: [],
      listedEntries: null,
      note: 'direct rg process: startup-to-exit with full stdout consumed; file reads are not preload-instrumented',
      probeScope: 'direct-process',
    },
    probeScope: 'direct-process',
    turnMs: durationMs,
    observerDurationMs: durationMs,
    manualWaitMs: 0,
    confirms: [],
  };
}

export function listSearchSpawns(run) {
  return (run?.probe?.spawns || []).filter(event => isSearchCommand(event.command));
}

export function compactResult(result) {
  if (!result) return result;
  const entries = sortedEntries(result.entries || []);
  const entriesDigest = sha256(entries.map(e => `${e.path}:${e.line}`).join('\n'));
  const pathDigest = sha256((result.paths || []).join('\n'));
  return {
    text: truncateText(result.text || '', 4096),
    textBytes: result.textBytes,
    textSha256: result.textSha256,
    details: result.details,
    rawDetails: result.rawDetails,
    matchCount: result.matchCount,
    pathCount: (result.paths || []).length,
    pathDigest,
    entryCount: entries.length,
    entryDigest: entriesDigest,
    entryContentDigest: contentDigestOf(entries),
    fastPath: result.fastPath ?? null,
    fastPathReason: result.fastPathReason ?? null,
    fastPathStats: result.fastPathStats ?? null,
    nativeSearchStarts: result.nativeSearchStarts ?? null,
    visited: result.visited ?? null,
    scanned: result.scanned ?? null,
    read: result.read ?? null,
    native: result.native ?? null,
    fallbackReason: result.fallbackReason ?? null,
    skippedReasons: result.skippedReasons ?? null,
    pathsSample: (result.paths || []).slice(0, 8),
    entriesSample: entries.slice(0, 8),
    isError: result.isError,
    complete: result.complete,
    truncated: result.truncated,
    status: result.status,
    reason: result.reason,
    engine: result.engine,
    outputBytes: result.outputBytes,
  };
}

export function compactProbe(probe) {
  if (!probe) return probe;
  return {
    nativeSearchStarts: probe.nativeSearchStarts,
    spawns: (probe.spawns || []).slice(0, 6),
    allSpawnCount: probe.allSpawnCount,
    searchProcessCount: probe.searchProcessCount,
    opensCount: (probe.opens || []).length,
    contentReadCount: probe.contentReadCount,
    candidateBodyReadCount: probe.candidateBodyReadCount,
    contentReadSample: (probe.contentReadFiles || []).slice(0, 12),
    candidateBodyReadSample: (probe.candidateBodyReadFiles || []).slice(0, 12),
    readOps: probe.readOps,
    bytesRead: probe.bytesRead,
    listedEntries: probe.listedEntries,
    listEventsCount: (probe.listEvents || []).length,
    winRead: probe.winRead || null,
    workerProbe: probe.workerProbe || null,
    note: probe.note,
  };
}

export function compactRun(run) {
  return {
    round: run.round,
    toolName: run.toolName,
    expectedToolName: run.expectedToolName,
    args: run.args,
    isError: run.isError,
    durationMs: run.durationMs,
    observerDurationMs: run.observerDurationMs,
    turnMs: run.turnMs,
    manualWaitMs: run.manualWaitMs,
    confirms: run.confirms,
    result: compactResult(run.result),
    probe: compactProbe(run.probe),
  };
}

export function readJsonlSafe(file) {
  return readJsonlFile(file);
}

// 1.1 same-caliber baseline probe: version, exact argv, ignore sources and
// path/size set digest only (never collects user body bytes).
// Obtain argv from real child-process observations, not an expected template.
export function observedNativeArgs(spawns) {
  const calls = spawns.filter(e => ['rg', 'rg.exe'].includes(path.basename(e.command).toLowerCase()))
  return { enumerate: calls.find(e => e.args.includes('--files'))?.args ?? null,
    match: calls.find(e => e.args.includes('--json'))?.args ?? null }
}

export function nativeBaselineProbe({ root, outFile, spawns = [], baselineJsonPath = path.join(repoRoot, 'archive/2026-12-22-search/bench/baseline-0.5.0.json') }) {
  const version = spawnSync('rg', ['--version'], { encoding: 'utf8' });
  const walk = (dir, rel = '') => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const rows = [];
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const item = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) rows.push(...walk(full, item));
      else if (entry.isFile()) rows.push(`${item}:${statSync(full).size}`);
    }
    return rows;
  };
  const rows = walk(root);
  const setDigest = sha256(rows.join('\n'));
  const ignoreSources = ['.gitignore', '.ignore', '.rgignore'].filter(name => existsSync(path.join(root, name)));
  let baseline = null;
  try { if (existsSync(baselineJsonPath)) baseline = JSON.parse(readFileSync(baselineJsonPath, 'utf8')); } catch { /* optional */ }
  const probe = {
    schema: 'pi-forge-native-project-bench/baseline-probe@1',
    capturedAt: new Date().toISOString(),
    rgVersion: version.status === 0 ? version.stdout.trim().split('\n')[0] : null,
    rgVersionExit: version.status,
    argv: observedNativeArgs(spawns),
    maxFileBytesNative: null,
    maxFileBytesControlledFallback: 8 * 1024 * 1024,
    ignoreSources,
    globalIgnoreSources: [
      path.join(process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] || '', '.gitconfig'),
      path.join(process.env.XDG_CONFIG_HOME || path.join(process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] || '', '.config'), 'git', 'ignore'),
    ].filter(p => existsSync(p)).map(p => path.basename(p)),
    setDigest,
    fileCount: rows.length,
    baseline050: baseline && baseline.ok ? {
      version: baseline.packageVersion,
      fileCount: baseline.fileCount,
      aggregateSha256: baseline.aggregateSha256,
    } : null,
    note: 'only version/argv/ignore names and path:size set digest; no user body bytes',
  };
  if (outFile) writeFileSync(outFile, JSON.stringify(probe, null, 2) + '\n');
  return probe;
}
