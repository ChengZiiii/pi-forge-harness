// Controlled fast execution path for project search (change
// accelerate-native-project-search, 2.1/2.5).
//
// The authorized walker in search-authorized.ts stays the only traversal and
// policy owner. This module replaces only its metadata/read seams:
//   stat     -> batched lstatSync in a resident on-demand worker
//   realpath -> batched realpathSync.native in that worker (same canonical
//               semantics as fs/promises.realpath for directories/roots)
//   read     -> strict readBounded-equivalent handle read, with before/after
//               fstat + native realpath + identity verification, split across
//               a fixed pool of at most 4 workers (1/4 of each batch per worker).
//
// Security/visibility invariants:
//   - Small batches (and small trees) continue on the original main-thread
//     path; no worker is started until a real workload threshold is reached.
//   - Worker reads use fs.promises.open/handle.read/handle.close, so the
//     test preload's open/read accounting and slow-disk delays still observe
//     every real body read (workers inherit NODE_OPTIONS via Node defaults).
//   - Cancellation uses a SharedArrayBuffer flag checked before open and
//     between read steps; in-flight work stops at the next step, no late
//     reads start, and a failed worker never triggers an implicit re-scan.
//   - Workers are unref'd while idle and ref'd while holding a task; an idle
//     timer releases the pool so extension reloads cannot leak threads.
//
// The worker source is a fixed literal (no user data is interpolated). It is
// embedded in the compiled module, so source (vitest) and dist runs execute
// the exact same worker entry without a separate build artifact.
// On Windows, an optional native reader (search-win-read.ts, koffi) may be
// injected at startup: the pool resolves koffi itself and passes the ABSOLUTE
// module path to the worker; native reads activate only when the worker-side
// initialization succeeds, otherwise the JS handle read below stays in charge
// (the reason is surfaced through the metadata reader marker).
import { Worker } from "node:worker_threads"
import { createRequire } from "node:module"
import { WINDOWS_READ_SOURCE } from "./search-win-read.js"

const moduleRequire = createRequire(import.meta.url)

export interface FastInfo {
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
  size?: number
  ino?: bigint
  dev?: bigint
}

export interface FastBaseSeams {
  stat(path: string): Promise<FastInfo>
  realpath(path: string): Promise<string>
  read(path: string, info: FastInfo): Promise<Buffer>
}

export interface FastSearchOptions {
  base: FastBaseSeams
  signal: AbortSignal
  check: () => void
  /** Explicit override; default comes from PI_FORGE_SEARCH_FAST !== "0". */
  enabled?: boolean
}

export interface FastPathStats {
  statCalls: number
  statBatches: number
  realpathCalls: number
  realpathBatches: number
  readBatches: number
  readFiles: number
  readBytes: number
}

export interface FastPathSnapshot {
  fastPath: "active" | "fallback"
  fastPathReason?: string
  fastPathReader?: "windows-native" | "js" | "mixed"
  fastPathStats: FastPathStats
}

export interface FastSearchSeams {
  stat(path: string): Promise<FastInfo>
  realpath(path: string): Promise<string>
  read(path: string, info: FastInfo): Promise<Buffer>
  snapshot(): FastPathSnapshot
  /** Resolves when every worker request issued by this seam has a response. */
  drain(): Promise<void>
  /** Cancels outstanding work, removes listeners and returns the final snapshot. */
  dispose(): FastPathSnapshot
}

/** Number of resident worker threads in the bounded pool. */
export const FAST_SEARCH_WORKERS = 4
/** First/any coalesced batch at or above this size activates the fast path. */
export const FAST_ACTIVATION_BATCH = 16
/** Cumulative metadata/read requests that activate even across tiny dirs. */
export const FAST_ACTIVATION_TOTAL = 64
/** Idle workers are released after this grace period (prevents reload leaks). */
export const FAST_IDLE_RELEASE_MS = 2000
/** Per-file cap, mirrored from search-js MAX_FILE_BYTES. */
export const FAST_MAX_FILE_BYTES = 8 * 1024 * 1024

/** Reversible environment switch; default enabled. */
export function fastSearchEnabled(override?: boolean): boolean {
  if (override !== undefined) return override
  const value = process.env.PI_FORGE_SEARCH_FAST
  return !(value === "0" || value === "false" || value === "off")
}

// Fixed worker source. CJS because eval workers provide require. Every item
// carries its own result; a cancellation flag (SharedArrayBuffer) is checked
// before each open and each read iteration.
const FAST_WORKER_SOURCE = `
"use strict";
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const fsp = require("node:fs/promises");

function isCancelled(flag) {
  return !!flag && Atomics.load(flag, 0) !== 0;
}
function errorInfo(error) {
  return {
    message: error && error.message ? String(error.message) : String(error),
    code: error && error.code ? String(error.code) : undefined,
    name: error && error.name ? String(error.name) : undefined,
  };
}
${WINDOWS_READ_SOURCE}
function statOne(p) {
  try {
    const s = fs.lstatSync(p, { bigint: true });
    return {
      ok: true,
      dev: String(s.dev),
      ino: String(s.ino),
      size: Number(s.size),
      isFile: s.isFile(),
      isDirectory: s.isDirectory(),
      isSymbolicLink: s.isSymbolicLink(),
    };
  } catch (error) {
    return { ok: false, error: errorInfo(error) };
  }
}
function realpathOne(p) {
  try {
    const fn = fs.realpathSync.native || fs.realpathSync;
    return { ok: true, value: fn(p) };
  } catch (error) {
    return { ok: false, error: errorInfo(error) };
  }
}
async function readOne(item, maxBytes, cancel) {
  if (isCancelled(cancel)) return { cancelled: true };
  let handle;
  try {
    handle = await fsp.open(item.path, "r");
    try {
      if (isCancelled(cancel)) return { cancelled: true };
      const before = fs.fstatSync(handle.fd, { bigint: true });
      const nativeRealpath = fs.realpathSync.native || fs.realpathSync;
      const initialPath = nativeRealpath(item.path);
      if (
        !before.isFile() ||
        initialPath !== item.path ||
        (item.ino !== undefined &&
          (String(before.ino) !== item.ino ||
            item.dev === undefined ||
            String(before.dev) !== item.dev))
      ) {
        throw new Error("Search target changed before read");
      }
      if (before.size > maxBytes) return { oversized: true };
      const bytes = Buffer.allocUnsafeSlow(Number(before.size) + 1);
      let total = 0;
      for (;;) {
        if (isCancelled(cancel)) return { cancelled: true };
        const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total >= bytes.length) break;
      }
      const after = fs.fstatSync(handle.fd, { bigint: true });
      const finalPath = nativeRealpath(item.path);
      if (after.size > maxBytes) return { oversized: true };
      if (
        total !== Number(before.size) ||
        before.ino !== after.ino ||
        before.dev !== after.dev ||
        after.size !== before.size ||
        finalPath !== item.path
      ) {
        throw new Error("Search target changed");
      }
      return {
        ok: true,
        buffer: bytes.buffer,
        length: Math.min(total, Number(before.size)),
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { ok: false, error: errorInfo(error) };
  }
}
let nativeReader = null;
let readerKind = "js";
let initFailure;
async function handleWork(msg) {
  const seq = msg.seq;
  try {
    if (msg.kind === "stat") {
      const out = [];
      for (const p of msg.paths) {
        if (isCancelled(msg.cancel)) { out.push({ ok: false, cancelled: true }); continue; }
        out.push(statOne(p));
      }
      parentPort.postMessage({ seq, ok: true, out, reader: readerKind });
      return;
    }
    if (msg.kind === "realpath") {
      const out = [];
      for (const p of msg.paths) {
        if (isCancelled(msg.cancel)) { out.push({ ok: false, cancelled: true }); continue; }
        out.push(realpathOne(p));
      }
      parentPort.postMessage({ seq, ok: true, out, reader: readerKind });
      return;
    }
    if (msg.kind === "read") {
      const out = nativeReader
        ? msg.items.map((item) => {
            if (isCancelled(msg.cancel)) return { cancelled: true };
            return nativeReader(item, msg.maxBytes, msg.cancel);
          })
        : await Promise.all(msg.items.map((item) => readOne(item, msg.maxBytes, msg.cancel)));
      const transfer = [];
      for (const item of out) if (item && item.ok && item.buffer) transfer.push(item.buffer);
      parentPort.postMessage({ seq, ok: true, out, reader: nativeReader ? "windows-native" : "js" }, transfer);
      return;
    }
    parentPort.postMessage({ seq, ok: false, error: { message: "Unknown fast worker request" } });
  } catch (error) {
    parentPort.postMessage({ seq, ok: false, error: errorInfo(error) });
  }
}
parentPort.on("message", async (msg) => {
  if (msg && msg.kind === "init-native-reader") {
    if (typeof msg.koffiModulePath === "string" && !nativeReader) {
      try {
        const koffi = require(msg.koffiModulePath);
        nativeReader = createWindowsReader(koffi);
        readerKind = typeof nativeReader === "function" ? "windows-native" : "js";
        if (readerKind !== "windows-native") nativeReader = null;
      } catch (error) {
        nativeReader = null;
        readerKind = "js";
        initFailure = errorInfo(error);
      }
    }
    parentPort.postMessage({ seq: msg.seq, ok: true, reader: readerKind, failure: initFailure });
    return;
  }
  await handleWork(msg);
});
`

function makeError(info: { message?: string; code?: string; name?: string } | string | undefined): Error {
  const message = typeof info === "string" ? info : info?.message ?? "Fast search worker failed"
  const error = new Error(message) as NodeJS.ErrnoException
  if (typeof info === "object" && info) {
    if (info.code) error.code = info.code
    if (info.name) error.name = info.name
  }
  return error
}

interface PoolWorker {
  worker: Worker
  pending: Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>
  seq: number
  task: PoolTask | null
  dead: boolean
  reader: "windows-native" | "js"
}

interface PoolTask {
  kind: "stat" | "realpath" | "read"
  message: Record<string, unknown>
  cancel: Int32Array
  seq?: number
  resolve: (value: any) => void
  reject: (error: Error) => void
}

class FastWorkerPool {
  private workers: PoolWorker[] = []
  private queue: PoolTask[] = []
  private starting: Promise<void> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private leases = 0
  private readerKind: "windows-native" | "js" | "mixed" = "js"
  private readerReason: string | undefined

  get reader(): "windows-native" | "js" | "mixed" { return this.readerKind }
  get readerFallbackReason(): string | undefined { return this.readerReason }

  /** A search that activated the fast path holds the pool resident until it
   * disposes, so an authorization prompt or matcher pause > idle grace can
   * never race an idle release against the next read/stat batch. */
  acquire(): void {
    this.leases++
    this.clearIdle()
  }

  release(): void {
    this.leases = Math.max(0, this.leases - 1)
    this.scheduleIdle()
  }

  private get alive(): PoolWorker[] {
    return this.workers.filter(worker => !worker.dead)
  }

  async ensureStarted(): Promise<void> {
    if (this.starting) return this.starting
    if (this.alive.length >= FAST_SEARCH_WORKERS) return
    this.starting = this.startMore().finally(() => { this.starting = null })
    return this.starting
  }

  private resolveKoffiPath(): string | undefined {
    if (process.platform !== "win32") return undefined
    try {
      const resolved = moduleRequire.resolve("koffi")
      return typeof resolved === "string" && resolved.length > 0 ? resolved : undefined
    } catch { return undefined }
  }

  private summarizeReader(): "windows-native" | "js" | "mixed" {
    const entries = this.alive
    if (entries.length === 0) return this.readerKind
    const natives = entries.filter(entry => entry.reader === "windows-native").length
    if (natives === 0) return "js"
    if (natives === entries.length) return "windows-native"
    return "mixed"
  }

  private async startMore(): Promise<void> {
    const need = FAST_SEARCH_WORKERS - this.alive.length
    const created: PoolWorker[] = []
    const koffiModulePath = this.resolveKoffiPath()
    if (process.platform === "win32" && koffiModulePath === undefined) {
      this.readerReason ??= "init-failed: koffi module not found"
    }
    try {
      for (let i = 0; i < need; i++) {
        const worker = new Worker(FAST_WORKER_SOURCE, {
          eval: true,
          execArgv: process.execArgv.filter(arg => !arg.startsWith("--input-type") && !/^--max[-_]old[-_]space[-_]size=/.test(arg)),
        })
        worker.unref()
        const entry: PoolWorker = { worker, pending: new Map(), seq: 0, task: null, dead: false, reader: "js" }
        worker.on("message", (message: any) => this.onMessage(entry, message))
        worker.on("error", error => this.onDead(entry, error instanceof Error ? error : new Error(String(error))))
        worker.on("exit", code => { if (!entry.dead) this.onDead(entry, new Error(`Fast search worker exited (${code})`)) })
        created.push(entry)
        this.workers.push(entry)
      }
      await Promise.all(created.map(async entry => {
        await new Promise<void>((resolve, reject) => {
          const onOnline = () => { entry.worker.off("error", onError); resolve() }
          const onError = (error: Error) => { entry.worker.off("online", onOnline); reject(error instanceof Error ? error : new Error(String(error))) }
          entry.worker.once("online", onOnline)
          entry.worker.once("error", onError)
        })
        if (koffiModulePath !== undefined) {
          try {
            const response = await this.sendInit(entry, koffiModulePath)
            if (response?.reader === "windows-native") entry.reader = "windows-native"
            else if (response?.failure?.message && this.readerReason === undefined) {
              this.readerReason = `init-failed: ${response.failure.message}`
            }
          } catch { /* init failure keeps the JS reader */ }
        }
      }))
      this.readerKind = this.summarizeReader()
    } catch (error) {
      for (const entry of created) {
        entry.dead = true
        const index = this.workers.indexOf(entry)
        if (index >= 0) this.workers.splice(index, 1)
        void entry.worker.terminate().catch(() => {})
      }
      if (this.alive.length === 0) throw error
    }
  }

  private sendInit(entry: PoolWorker, koffiModulePath: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const seq = ++entry.seq
      entry.pending.set(seq, { resolve, reject })
      entry.worker.ref()
      try {
        entry.worker.postMessage({ seq, kind: "init-native-reader", koffiModulePath })
      } catch (error) {
        entry.pending.delete(seq)
        entry.worker.unref()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private onMessage(entry: PoolWorker, message: any): void {
    const seq = message?.seq
    if (typeof seq !== "number") return
    const pending = entry.pending.get(seq)
    if (!pending) return
    entry.pending.delete(seq)
    const task = entry.task
    if (task && task.seq === seq) entry.task = null
    if (task && task.kind === "read" && (message.reader === "windows-native" || message.reader === "js")) {
      entry.reader = message.reader
      this.readerKind = this.summarizeReader()
    }
    if (message.ok === false) pending.reject(makeError(message.error))
    else pending.resolve(message)
    if (!entry.task) entry.worker.unref()
    this.pump()
    this.scheduleIdle()
  }

  private onDead(entry: PoolWorker, error: Error): void {
    if (entry.dead) return
    entry.dead = true
    const index = this.workers.indexOf(entry)
    if (index >= 0) this.workers.splice(index, 1)
    const pending = [...entry.pending.values()]
    entry.pending.clear()
    for (const item of pending) item.reject(error)
    if (entry.task) {
      const task = entry.task
      entry.task = null
      task.reject(error)
    }
    this.pump()
    this.scheduleIdle()
  }

  submit(kind: "stat" | "realpath" | "read", payload: Record<string, unknown>, cancel: Int32Array): Promise<any> {
    if (Atomics.load(cancel, 0) !== 0) return Promise.resolve({ cancelled: true })
    this.clearIdle()
    return new Promise<any>((resolve, reject) => {
      this.queue.push({
        kind,
        message: { kind, ...payload, cancel },
        cancel,
        resolve,
        reject,
      })
      this.pump()
    })
  }

  private pump(): void {
    for (const entry of this.alive) {
      if (entry.task) continue
      let task = this.queue.shift()
      while (task && Atomics.load(task.cancel, 0) !== 0) {
        task.resolve({ cancelled: true })
        task = this.queue.shift()
      }
      if (!task) break
      const seq = ++entry.seq
      task.seq = seq
      entry.task = task
      entry.pending.set(seq, { resolve: task.resolve, reject: task.reject })
      entry.worker.ref()
      try {
        entry.worker.postMessage({ seq, ...task.message })
      } catch (error) {
        entry.pending.delete(seq)
        entry.task = null
        entry.worker.unref()
        task.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    if (this.queue.length > 0 && this.alive.length === 0) {
      const tasks = this.queue.splice(0)
      for (const task of tasks) task.reject(new Error("Fast search workers unavailable"))
    }
    this.scheduleIdle()
  }

  private scheduleIdle(): void {
    const idle = this.leases === 0 && this.queue.length === 0 && this.alive.every(entry => !entry.task && entry.pending.size === 0)
    if (!idle) {
      this.clearIdle()
      return
    }
    if (this.idleTimer) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const stillIdle = this.leases === 0 && this.queue.length === 0 && this.alive.every(entry => !entry.task && entry.pending.size === 0)
      if (!stillIdle) return
      const workers = this.workers.splice(0)
      for (const entry of workers) {
        entry.dead = true
        entry.worker.unref()
        void entry.worker.terminate().catch(() => {})
      }
    }, FAST_IDLE_RELEASE_MS)
    this.idleTimer.unref?.()
  }

  private clearIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }
}

let sharedPool: FastWorkerPool | null = null
function getPool(): FastWorkerPool {
  if (!sharedPool) sharedPool = new FastWorkerPool()
  return sharedPool
}

interface PendingCall {
  resolve: (value: any) => void
  reject: (error: Error) => void
}

interface ReadPending extends PendingCall {
  path: string
  info: FastInfo
}

export function createFastSearchSeams(options: FastSearchOptions): FastSearchSeams {
  const { base, signal } = options
  const enabled = fastSearchEnabled(options.enabled)
  const stats: FastPathStats = {
    statCalls: 0,
    statBatches: 0,
    realpathCalls: 0,
    realpathBatches: 0,
    readBatches: 0,
    readFiles: 0,
    readBytes: 0,
  }

  let active = false
  let used = false
  let leased = false
  let disposed = false
  let activationFailed: string | undefined
  let failureReason: string | undefined
  let activating: Promise<boolean> | null = null
  let cumulative = 0
  let maxBatch = 0
  const flags = new Set<Int32Array>()
  const pendingOps = new Set<Promise<any>>()

  const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error("Search aborted", { cause: signal.reason }))
  const poolReaderReason = () => (active && sharedPool?.reader === "js" ? sharedPool.readerFallbackReason : undefined)
  // Oversized sentinel buffers (MAX+1) disclose a skip, not body bytes read.
  const countReadBytes = (bytes: Buffer) => {
    if (bytes.length <= FAST_MAX_FILE_BYTES) stats.readBytes += bytes.length
  }
  const onAbort = () => {
    for (const flag of flags) Atomics.store(flag, 0, 1)
  }
  signal.addEventListener("abort", onAbort, { once: true })

  const shouldActivate = (batchSize: number): boolean => {
    if (!enabled || activationFailed) return false
    if (batchSize > maxBatch) maxBatch = batchSize
    cumulative += batchSize
    return maxBatch >= FAST_ACTIVATION_BATCH || cumulative >= FAST_ACTIVATION_TOTAL
  }

  const activate = async (): Promise<boolean> => {
    if (active) return true
    if (!enabled || activationFailed) return false
    if (activating) return activating
    activating = (async () => {
      try {
        const pool = getPool()
        await pool.ensureStarted()
        if (signal.aborted || disposed) return false
        if (!leased) {
          pool.acquire()
          leased = true
        }
        active = true
        return true
      } catch (error) {
        const value = error instanceof Error ? error.message : String(error)
        activationFailed = `worker-unavailable: ${value}`
        return false
      }
    })().finally(() => { activating = null })
    return activating
  }

  const runPaths = async (
    kind: "stat" | "realpath",
    batch: { path: string; resolve: (value: any) => void; reject: (error: Error) => void }[],
  ): Promise<void> => {
    if (signal.aborted) {
      for (const item of batch) item.reject(abortError())
      return
    }
    const cancel = new Int32Array(new SharedArrayBuffer(4))
    flags.add(cancel)
    try {
      const chunkCount = kind === "realpath" && batch.length >= FAST_SEARCH_WORKERS ? FAST_SEARCH_WORKERS : 1
      const chunks = Array.from({ length: chunkCount }, () => [] as typeof batch)
      batch.forEach((item, index) => { chunks[index % chunkCount]!.push(item) })
      await Promise.all(chunks.map(async chunk => {
        if (chunk.length === 0) return
        try {
          const submitted = getPool().submit(kind, { paths: chunk.map(item => item.path) }, cancel)
          pendingOps.add(submitted)
          let response: any
          try { response = await submitted } finally { pendingOps.delete(submitted) }
          if (kind === "stat") stats.statBatches++
          else stats.realpathBatches++
          if (response.cancelled) {
            for (const item of chunk) item.reject(abortError())
            return
          }
          const out = Array.isArray(response.out) ? response.out : []
          for (const [index, item] of chunk.entries()) {
            const row = out[index]
            if (!row) { item.reject(new Error("Invalid fast worker response")); continue }
            if (row.cancelled) { item.reject(abortError()); continue }
            if (!row.ok) { item.reject(makeError(row.error)); continue }
            if (kind === "stat") {
              item.resolve({
                dev: BigInt(row.dev),
                ino: BigInt(row.ino),
                size: row.size,
                isFile: () => row.isFile === true,
                isDirectory: () => row.isDirectory === true,
                isSymbolicLink: () => row.isSymbolicLink === true,
              })
            } else {
              item.resolve(row.value)
            }
          }
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error))
          failureReason ??= `worker-failed: ${failure.message}`
          for (const item of chunk) item.reject(failure)
        }
      }))
    } finally {
      flags.delete(cancel)
    }
  }

  const fallbackReads = async (batch: ReadPending[]): Promise<void> => {
    await Promise.all(batch.map(async item => {
      try {
        const bytes = await base.read(item.path, item.info)
        countReadBytes(bytes)
        item.resolve(bytes)
      } catch (error) {
        item.reject(error instanceof Error ? error : new Error(String(error)))
      }
    }))
  }

  const dispatchReads = async (batch: ReadPending[]): Promise<void> => {
    if (signal.aborted) {
      for (const item of batch) item.reject(abortError())
      return
    }
    const cancel = new Int32Array(new SharedArrayBuffer(4))
    flags.add(cancel)
    try {
      const chunkCount = Math.min(FAST_SEARCH_WORKERS, batch.length)
      const chunks = Array.from({ length: chunkCount }, () => [] as ReadPending[])
      batch.forEach((item, index) => chunks[index % chunkCount]!.push(item))
      stats.readBatches++
      await Promise.all(chunks.map(async chunk => {
        if (chunk.length === 0) return
        try {
          const submitted = getPool().submit("read", {
            items: chunk.map(item => ({
              path: item.path,
              ino: item.info.ino !== undefined ? String(item.info.ino) : undefined,
              dev: item.info.dev !== undefined ? String(item.info.dev) : undefined,
            })),
            maxBytes: FAST_MAX_FILE_BYTES,
          }, cancel)
          pendingOps.add(submitted)
          let response: any
          try { response = await submitted } finally { pendingOps.delete(submitted) }
          if (response.cancelled) {
            for (const item of chunk) item.reject(abortError())
            return
          }
          const out = Array.isArray(response.out) ? response.out : []
          for (const [index, item] of chunk.entries()) {
            const row = out[index]
            if (!row) { item.reject(new Error("Invalid fast worker response")); continue }
            if (row.cancelled) { item.reject(abortError()); continue }
            if (row.oversized) { item.resolve(Buffer.alloc(FAST_MAX_FILE_BYTES + 1)); continue }
            if (!row.ok) { item.reject(makeError(row.error)); continue }
            const bytes = Buffer.from(row.buffer, 0, row.length)
            stats.readBytes += bytes.length
            item.resolve(bytes)
          }
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error))
          failureReason ??= `worker-failed: ${failure.message}`
          for (const item of chunk) item.reject(failure)
        }
      }))
    } finally {
      flags.delete(cancel)
    }
  }

  let statQueue: { path: string; resolve: (value: any) => void; reject: (error: Error) => void }[] = []
  let statScheduled = false
  const flushStats = async () => {
    statScheduled = false
    const batch = statQueue.splice(0)
    if (batch.length === 0) return
    if (signal.aborted) {
      for (const item of batch) item.reject(abortError())
      return
    }
    if (!active && shouldActivate(batch.length)) {
      const ok = await activate()
      if (!ok) {
        if (signal.aborted) {
          for (const item of batch) item.reject(abortError())
          return
        }
        await Promise.all(batch.map(async item => {
          try { item.resolve(await base.stat(item.path)) }
          catch (error) { item.reject(error instanceof Error ? error : new Error(String(error))) }
        }))
        return
      }
    }
    if (!active) {
      await Promise.all(batch.map(async item => {
        try { item.resolve(await base.stat(item.path)) }
        catch (error) { item.reject(error instanceof Error ? error : new Error(String(error))) }
      }))
      return
    }
    used = true
    await runPaths("stat", batch)
  }

  let realpathQueue: { path: string; resolve: (value: any) => void; reject: (error: Error) => void }[] = []
  let realpathScheduled = false
  const flushRealpaths = async () => {
    realpathScheduled = false
    const batch = realpathQueue.splice(0)
    if (batch.length === 0) return
    if (signal.aborted) {
      for (const item of batch) item.reject(abortError())
      return
    }
    if (!active && shouldActivate(batch.length)) {
      const ok = await activate()
      if (!ok) {
        if (signal.aborted) {
          for (const item of batch) item.reject(abortError())
          return
        }
        await Promise.all(batch.map(async item => {
          try { item.resolve(await base.realpath(item.path)) }
          catch (error) { item.reject(error instanceof Error ? error : new Error(String(error))) }
        }))
        return
      }
    }
    if (!active) {
      await Promise.all(batch.map(async item => {
        try { item.resolve(await base.realpath(item.path)) }
        catch (error) { item.reject(error instanceof Error ? error : new Error(String(error))) }
      }))
      return
    }
    used = true
    await runPaths("realpath", batch)
  }

  let readQueue: ReadPending[] = []
  let readScheduled = false
  const flushReads = async () => {
    readScheduled = false
    const batch = readQueue.splice(0)
    if (batch.length === 0) return
    if (signal.aborted) {
      for (const item of batch) item.reject(abortError())
      return
    }
    if (!active && shouldActivate(batch.length)) {
      const ok = await activate()
      if (!ok) {
        if (signal.aborted) {
          for (const item of batch) item.reject(abortError())
          return
        }
        await fallbackReads(batch)
        return
      }
    }
    if (!active) {
      await fallbackReads(batch)
      return
    }
    used = true
    await dispatchReads(batch)
  }

  return {
    stat(path: string) {
      stats.statCalls++
      if (!active) {
        // Coalesce only once activation is possible; before that the original
        // seam behavior is preserved byte-for-byte (small trees, first batch).
        if (!enabled || activationFailed || signal.aborted) return base.stat(path)
        return new Promise<FastInfo>((resolve, reject) => {
          statQueue.push({ path, resolve, reject })
          if (!statScheduled) {
            statScheduled = true
            queueMicrotask(() => { void flushStats() })
          }
        })
      }
      return new Promise<FastInfo>((resolve, reject) => {
        if (signal.aborted) { reject(abortError()); return }
        statQueue.push({ path, resolve, reject })
        if (!statScheduled) {
          statScheduled = true
          queueMicrotask(() => { void flushStats() })
        }
      })
    },
    realpath(path: string) {
      stats.realpathCalls++
      if (!active) {
        if (!enabled || activationFailed || signal.aborted) return base.realpath(path)
        return new Promise<string>((resolve, reject) => {
          realpathQueue.push({ path, resolve, reject })
          if (!realpathScheduled) {
            realpathScheduled = true
            queueMicrotask(() => { void flushRealpaths() })
          }
        })
      }
      return new Promise<string>((resolve, reject) => {
        if (signal.aborted) { reject(abortError()); return }
        realpathQueue.push({ path, resolve, reject })
        if (!realpathScheduled) {
          realpathScheduled = true
          queueMicrotask(() => { void flushRealpaths() })
        }
      })
    },
    read(path: string, info: FastInfo) {
      stats.readFiles++
      if (!enabled || (!active && activationFailed)) {
        const pending = base.read(path, info)
        pending.then(bytes => countReadBytes(bytes), () => {})
        return pending
      }
      return new Promise<Buffer>((resolve, reject) => {
        if (signal.aborted) { reject(abortError()); return }
        readQueue.push({ path, info, resolve, reject })
        if (!readScheduled) {
          readScheduled = true
          queueMicrotask(() => { void flushReads() })
        }
      })
    },
    snapshot() {
      let reason: string | undefined
      if (!enabled) reason = "disabled"
      else if (failureReason) reason = failureReason
      else if (!used && activationFailed) reason = activationFailed
      else if (!used && cumulative > 0) reason = "small-tree"
      else if (!used && stats.readFiles === 0 && stats.statCalls === 0) reason = "no-work"
      else if (used && poolReaderReason()) reason = poolReaderReason()
      const pool = sharedPool
      return {
        fastPath: used ? "active" : "fallback",
        ...(reason ? { fastPathReason: reason } : {}),
        ...(used && pool ? { fastPathReader: pool.reader } : {}),
        fastPathStats: { ...stats },
      }
    },
    dispose() {
      disposed = true
      signal.removeEventListener("abort", onAbort)
      // Any work left over at search end is cancelled; do not start late reads.
      for (const flag of flags) Atomics.store(flag, 0, 1)
      if (leased) {
        leased = false
        getPool().release()
      }
      return this.snapshot()
    },
    async drain() {
      while (pendingOps.size > 0) await Promise.allSettled([...pendingOps])
    },
  }
}
