// Real-Pi RPC harness for tests/offline/shell-search-bench.mjs.
// Runs scripted grep/find calls through the official Pi RPC host with isolated
// HOME, an offline deterministic provider, an event observer and the preload
// probe (process spawn + file read/list accounting).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv } from './hardened-env.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const defaultPi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
export const repoRoot = path.resolve(here, '../..');
export const distExtension = path.join(repoRoot, 'dist', 'index.js');
export function resolveDistExtension(env = process.env) {
  const override = env.PI_FORGE_BENCH_EXTENSION;
  if (override && override.trim()) return path.resolve(override);
  return distExtension;
}
export const providerExtension = path.join(here, 'shell-search-bench-provider.js');
export const observerExtension = path.join(here, 'shell-search-bench-observer.js');
export const probePreload = path.join(here, 'shell-search-bench-probe.cjs');
const networkGuard = path.join(here, 'network-guard.cjs');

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

export function readJsonl(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      /* ignore a torn line after a timeout kill */
    }
  }
  return rows;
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

function normalizePathForCompare(value) {
  return String(value || '').replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
}

export function isUnder(root, candidate) {
  const rootNorm = normalizePathForCompare(path.resolve(root));
  const candidateNorm = normalizePathForCompare(path.resolve(candidate));
  return candidateNorm === rootNorm || candidateNorm.startsWith(rootNorm.replace(/\/$/, '') + '/');
}

function basenameLower(command) {
  return path.basename(String(command || '')).toLowerCase();
}

function isSearchProcess(command) {
  return /^(rg|fd)(\.exe)?$/.test(basenameLower(command));
}

function extractPaths(text, details, toolName) {
  const paths = new Set();
  if (details && Array.isArray(details.output)) {
    for (const item of details.output) {
      if (item && typeof item === 'object') {
        if (typeof item.path === 'string') paths.add(item.path);
        else if (item.entry && typeof item.entry.path === 'string') paths.add(item.entry.path);
      }
    }
  }
  if (paths.size) return [...paths];
  const lines = String(text || '').split(/\r?\n/);
  if (toolName === 'find') {
    for (const line of lines) {
      if (!line || line.startsWith('[forge search:') || line.startsWith('[truncated') || line.startsWith('[')) continue;
      if (/^\s/.test(line)) continue;
      if (line.includes('\0')) continue;
      if (line.startsWith('(')) continue;
      paths.add(line.trim());
    }
    return [...paths];
  }
  let currentFile = null;
  for (const line of lines) {
    if (/^[^:]+:$/.test(line) && !line.startsWith('Found ')) {
      currentFile = line.slice(0, -1);
      continue;
    }
    const match = /^(.+?):(\d+):\s?(.*)$/.exec(line);
    if (match) {
      paths.add(match[1]);
      currentFile = null;
      continue;
    }
    const forgeLine = /^\s+Line (\d+):/.exec(line);
    if (forgeLine && currentFile) paths.add(currentFile);
  }
  return [...paths];
}

function parseMatchCount(text, details, toolName) {
  if (details && typeof details.matches === 'number' && toolName === 'grep') return details.matches;
  if (details && typeof details.count === 'number' && toolName === 'find') return details.count;
  const forgeHead = /^Found (\d+) matches?/m.exec(text || '');
  if (forgeHead) return Number(forgeHead[1]);
  if (/^No matches found\b/m.test(text || '') || /^No files found\b/m.test(text || '')) return 0;
  if (toolName === 'find') {
    return String(text || '').split(/\r?\n/).filter(line => line && !line.startsWith('[') && !line.startsWith('(') && !/No files found/.test(line)).length;
  }
  const lines = String(text || '').split(/\r?\n/).filter(line => /^.+?:\d+:\s/.test(line));
  return lines.length;
}

function quoteCmd(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

function killTree(child) {
  try {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } catch { /* best effort */ }
}

function parseRootsForProbe(roots) {
  return JSON.stringify(roots.map(root => path.resolve(root)));
}

/**
 * Run a sequential tool script through real Pi RPC.
 * Throws a BenchTimeoutError on timeout (after killing the Pi process tree).
 */
export async function runPiToolScript(options) {
  const {
    engine,
    cwd,
    script,
    watchRoots = [cwd],
    cellRoot,
    timeoutMs = 300_000,
    prompt = 'Execute the benchmark script.',
    confirmPolicy = () => false,
    pathOverride,
    envExtra = {},
    extraExtensions = [],
    pi = defaultPi,
    label = engine,
    slowReadMs = 0,
    cleanupCwdPi = true,
    extensionPath = resolveDistExtension(),
  } = options;

  mkdirSync(cellRoot, { recursive: true });
  const isolated = createIsolatedEnv(cellRoot);
  const probeLog = path.join(cellRoot, 'probe.jsonl');
  const eventLog = path.join(cellRoot, 'events.jsonl');
  const providerLog = path.join(cellRoot, 'provider.jsonl');
  const scriptPath = path.join(cellRoot, 'script.json');
  const stderrPath = path.join(cellRoot, 'stderr.log');
  writeFileSync(scriptPath, JSON.stringify(script, null, 2) + '\n');
  writeFileSync(probeLog, '');
  writeFileSync(eventLog, '');
  writeFileSync(providerLog, '');

  const nodeOptions = `--require=${quoteCmd(networkGuard.replaceAll('\\', '/'))} --require=${quoteCmd(probePreload.replaceAll('\\', '/'))}`;
  const env = {
    ...isolated.env,
    SHELL_BENCH_PROBE_LOG: probeLog,
    SHELL_BENCH_EVENT_LOG: eventLog,
    SHELL_BENCH_PROVIDER_LOG: providerLog,
    SHELL_BENCH_TOOL_SCRIPT: scriptPath,
    SHELL_BENCH_WATCH_ROOTS: parseRootsForProbe(watchRoots),
    SHELL_BENCH_SLOW_READ_MS: String(Math.max(0, Number(slowReadMs) || 0)),
    NODE_OPTIONS: nodeOptions,
    ...envExtra,
  };
  if (pathOverride) env.PATH = pathOverride;

  const args = [
    '--mode', 'rpc',
    '--session-id', `bench-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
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
    ...extraExtensions.flatMap(item => ['--extension', item]),
  ];
  if (engine === 'forge') {
    args.push('--no-builtin-tools', '--extension', extensionPath);
  } else {
    // Native Pi control: explicitly allowlist the built-in tools used by the
    // script so isolated agent settings cannot leave them inactive.
    const toolNames = [...new Set(script.map(item => item.toolName).filter(Boolean))];
    if (toolNames.length) args.push('--tools', toolNames.join(','));
  }

  const quoted = [pi, ...args].map(quoteCmd).join(' ');
  const startedAt = Date.now();
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  const records = [];
  const confirms = [];
  let buffer = '';
  let stderr = '';
  let exit;
  let timedOut = false;
  let closing = false;
  const exited = new Promise(resolve => {
    child.on('exit', (code, signal) => {
      exit = { code, signal, at: Date.now() };
      resolve(exit);
    });
    child.on('error', error => {
      stderr += `\nSPAWN_ERROR:${error?.stack || error}`;
      exit = exit || { code: -1, signal: 'spawn-error', at: Date.now() };
      resolve(exit);
    });
  });

  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      reject(Object.assign(new Error(`${label}: timeout after ${timeoutMs}ms`), { code: 'BENCH_TIMEOUT' }));
    }, timeoutMs);
  });

  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        stderr += `\nINVALID_RPC_LINE:${line}`;
        continue;
      }
      event._receivedAt = Date.now();
      records.push(event);
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        let confirmed = false;
        try {
          confirmed = Boolean(confirmPolicy(event));
        } catch (error) {
          stderr += `\nCONFIRM_POLICY_ERROR:${error?.stack || error}`;
        }
        confirms.push({ id: event.id, title: event.title, message: event.message, confirmed, at: Date.now() });
        try {
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed }) + '\n');
        } catch { /* process may be closing */ }
      }
      if (event.type === 'agent_settled' && !closing && !timedOut) {
        closing = true;
        try { child.stdin.end(); } catch { /* already closed */ }
      }
    }
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  try {
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: prompt }) + '\n');
    await Promise.race([exited, timeoutPromise]);
  } catch (error) {
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))]);
    if (timedOut) {
      if (cleanupCwdPi) {
        try { rmSync(path.join(cwd, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
      }
      error.records = records;
      error.confirms = confirms;
      error.stderr = stderr;
      error.probe = readJsonl(probeLog);
      error.events = readJsonl(eventLog);
      error.elapsedMs = Date.now() - startedAt;
      error.cellRoot = cellRoot;
    }
    clearTimeout(timer);
    throw error;
  }
  clearTimeout(timer);

  const elapsedMs = Date.now() - startedAt;
  if (cleanupCwdPi) {
    try { rmSync(path.join(cwd, '.pi'), { recursive: true, force: true }); } catch { /* fixture-owned */ }
  }
  const probe = readJsonl(probeLog);
  const observer = readJsonl(eventLog);
  const recordsText = records.map(record => JSON.stringify({ ...record, _receivedAt: undefined })).join('\n');
  try {
    appendFileSync(stderrPath, stderr);
  } catch { /* best effort */ }

  if (stderr.includes('INVALID_RPC_LINE') || stderr.includes('SPAWN_ERROR') || /extension_error/.test(recordsText)) {
    // Keep going: callers inspect records/error details. Only hard spawn failures throw.
  }
  if (exit && exit.code !== 0 && !timedOut) {
    const extensionErrors = records.filter(record => record.type === 'extension_error');
    const error = new Error(`${label}: Pi exited with code ${exit.code}; extensionErrors=${JSON.stringify(extensionErrors)} stderr=${stderr.slice(-2000)}`);
    error.code = 'PI_EXIT';
    error.records = records;
    error.confirms = confirms;
    error.probe = probe;
    error.events = observer;
    throw error;
  }

  const toolEnds = records.filter(record => record.type === 'tool_execution_end');
  const observerStarts = observer.filter(event => event.kind === 'tool_start');
  const observerEnds = observer.filter(event => event.kind === 'tool_end');
  const envelopeEpoch = Date.now();

  const toolRuns = toolEnds.map((endRecord, index) => {
    const toolName = endRecord.toolName;
    const callId = endRecord.toolCallId;
    const scriptItem = script[index] || {};
    const startEvent = observerStarts.find(event => event.toolCallId === callId) || observerStarts[index];
    const endEvent = observerEnds.find(event => event.toolCallId === callId) || observerEnds[index];
    const startAt = startEvent?.at ?? (endRecord._receivedAt - (endRecord.durationMs || 0));
    const endAt = endEvent?.at ?? endRecord._receivedAt;
    const windowStart = startAt - 2;
    const windowEnd = endAt + 2;
    const events = probe.filter(event => typeof event.at === 'number' && event.at >= windowStart && event.at <= windowEnd);
    const spawns = events.filter(event => event.kind === 'spawn');
    const searchSpawns = spawns.filter(event => isSearchProcess(event.command));
    const opens = events.filter(event => event.kind === 'open');
    const readEvents = events.filter(event => event.kind === 'read');
    const lists = events.filter(event => event.kind === 'list');
    const contentReadPaths = [...new Set(readEvents.map(event => event.path))];
    const text = textOfTool(endRecord.result);
    const details = endRecord.result && typeof endRecord.result === 'object' ? endRecord.result.details ?? null : null;
    const durationMs = Number.isFinite(endRecord.durationMs) ? endRecord.durationMs : (endEvent?.durationMs ?? (endAt - startAt));
    const detailsSummary = details && typeof details === 'object'
      ? {
        keys: Object.keys(details),
        matches: typeof details.matches === 'number' ? details.matches : undefined,
        count: typeof details.count === 'number' ? details.count : undefined,
        truncated: details.truncated,
        outputBytes: details.outputBytes,
        outputLength: Array.isArray(details.output) ? details.output.length : undefined,
      }
      : null;
    return {
      index,
      expectedToolName: scriptItem.toolName,
      toolName,
      toolCallId: callId,
      args: scriptItem.args ?? null,
      isError: endRecord.isError === true,
      durationMs,
      observerDurationMs: startEvent && endEvent ? endEvent.at - startEvent.at : null,
      startedAtMonotonic: startAt,
      endedAtMonotonic: endAt,
      result: {
        text: text.length > 32768 ? text.slice(0, 32768) + '\n[bench truncation]' : text,
        textBytes: Buffer.byteLength(text),
        textSha256: sha256(text),
        details: detailsSummary,
        rawDetails: details && typeof details === 'object' ? JSON.parse(JSON.stringify(details, (key, value) => (key === 'output' ? undefined : value))) : null,
        matchCount: parseMatchCount(text, details, toolName),
        paths: extractPaths(text, details, toolName),
      },
      probe: {
        spawns: searchSpawns.map(event => ({ command: event.command, args: event.args, cwd: event.cwd })),
        allSpawnCount: spawns.length,
        searchProcessCount: searchSpawns.length,
        opens: opens.map(event => ({ path: event.path, flags: event.flags })),
        contentReadFiles: contentReadPaths.sort(),
        contentReadCount: contentReadPaths.length,
        readOps: readEvents.length,
        bytesRead: readEvents.reduce((sum, event) => sum + (Number(event.bytes) || 0), 0),
        listEvents: lists.map(event => ({ path: event.path, entries: event.entries })),
        listedEntries: lists.reduce((sum, event) => sum + (Number(event.entries) || 0), 0),
      },
    };
  });

  return {
    label,
    engine,
    cwd,
    extensionPath: engine === 'forge' ? extensionPath : null,
    cellRoot,
    exit,
    elapsedMs,
    confirms,
    probeTotals: {
      spawnCount: probe.filter(event => event.kind === 'spawn').length,
      searchSpawnCount: probe.filter(event => event.kind === 'spawn' && isSearchProcess(event.command)).length,
      readOps: probe.filter(event => event.kind === 'read').length,
      listEvents: probe.filter(event => event.kind === 'list').length,
    },
    toolRuns,
    recordsCount: records.length,
    observerEventCount: observer.length,
    extensionErrors: records.filter(record => record.type === 'extension_error'),
    stderr: stderr.slice(-4000),
    envelopeEpoch,
  };
}
