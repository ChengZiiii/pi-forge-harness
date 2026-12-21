// guard/instrument.mjs — preload instrumentation for the black-box search guard.
// Loaded with `node --import` in the driver process; every worker_thread gets
// guard/worker-preload.cjs injected via execArgv `-r` (eval workers silently
// ignore `--import` on Node v24.14.0). It patches only Node APIs at runtime;
// product files are read, never modified.
//
// Captures (JSONL per pid/thread, under PI_FORGE_GUARD_LOG_DIR):
//   read-*   : fs.promises open/opendir/readdir/readFile + FileHandle.read,
//              fs sync openSync/readSync/closeSync (+ metadata), and
//              'pi-forge:win-read' diagnostics events (native/Koffi reads),
//              with cross-thread wall timestamps.
//   spawn-*  : ChildProcess.prototype.spawn calls (original file/argv), close
//              events, and injected fake-rg substitutions.
//   stdin-*  : exact bytes written to each child's stdin.
//
// Supports slow-read injection and fake-rg substitution through the control
// JSON at PI_FORGE_GUARD_CONTROL, read synchronously at event time so worker
// threads see scenario changes made by the main driver.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { syncBuiltinESMExports } from "node:module"
import { threadId } from "node:worker_threads"
import childProcess from "node:child_process"
import workerThreads from "node:worker_threads"
import fsMeter from "./fs-meter.cjs"

const SELF_PATH = fileURLToPath(import.meta.url)
const WORKER_PRELOAD_PATH = resolve(SELF_PATH, "..", "worker-preload.cjs")
const FAKE_RG = process.env.PI_FORGE_GUARD_FAKE_RG || resolve(SELF_PATH, "..", "fake-rg.mjs")
const LOG_DIR = process.env.PI_FORGE_GUARD_LOG_DIR
const CONTROL = process.env.PI_FORGE_GUARD_CONTROL

const now = () => performance.timeOrigin + performance.now()
const tag = () => `${process.pid}-${threadId}`

let seq = 0
let logging = false
const logPath = kind => resolve(LOG_DIR, `${kind}-${tag()}.jsonl`)

function logEvent(kind, obj) {
  if (!LOG_DIR || logging) return
  logging = true
  try {
    appendFileSync(logPath(kind), JSON.stringify({ t: now(), pid: process.pid, tid: threadId, ...obj }) + "\n")
  } catch { /* best effort */ } finally { logging = false }
}

function readControl() {
  if (!CONTROL) return {}
  try { return JSON.parse(readFileSync(CONTROL, "utf8")) } catch { return {} }
}

function isRg(file) {
  if (typeof file !== "string") return false
  const b = basename(file).toLowerCase()
  return b === "rg" || b === "rg.exe"
}

function slowSpec(path) {
  const slow = readControl()?.slow
  if (!slow || !(slow.delayMs > 0)) return null
  if (typeof slow.substring === "string" && slow.substring.length > 0) {
    if (!String(path).toLowerCase().includes(slow.substring.toLowerCase())) return null
  }
  return slow
}

// ---- fs metering: node:fs/promises + sync openSync/readSync/closeSync + metadata
//      + 'pi-forge:win-read' diagnostics channel (shared with worker preload) ----
if (LOG_DIR) {
  const isSlow = path => slowSpec(path)
  fsMeter.installFsInstrumentation({ log: obj => logEvent("read", obj), isSlow })
  fsMeter.subscribeWinReadChannel({ log: obj => logEvent("read", obj), isSlow })
}

// ---- child_process instrumentation (spawn args + stdin capture + fake rg) ----
if (LOG_DIR) {
  const origProtoSpawn = childProcess.ChildProcess.prototype.spawn

  childProcess.ChildProcess.prototype.spawn = function guardedSpawn(options) {
    const mySeq = ++seq
    const originalFile = options?.file
    const originalArgs = Array.isArray(options?.args) ? [...options.args] : []
    const rg = isRg(originalFile)
    const ctl = readControl()
    let substituted = null
    const dumpPath = resolve(LOG_DIR, `stdin-${process.pid}-${threadId}-${mySeq}.bin`)

    if (rg && ctl.fakeRg === "stall-empty-output" || rg && ctl.fakeRg === "fail-fast") {
      substituted = ctl.fakeRg
      const argsRest = originalArgs.length > 0 &&
        basename(originalArgs[0]).toLowerCase() === basename(originalFile).toLowerCase()
        ? originalArgs.slice(1)
        : originalArgs
      options = {
        ...options,
        file: process.execPath,
        args: [process.execPath, FAKE_RG, substituted, originalFile, ...argsRest],
      }
    }

    let started
    try {
      started = origProtoSpawn.call(this, options)
      try { writeFileSync(dumpPath, Buffer.alloc(0)) } catch { /* best effort */ }
    } catch (error) {
      logEvent("spawn", {
        type: "spawn-error", seq: mySeq, file: originalFile, argv: originalArgs,
        rg, substituted, error: error?.code || error?.message || String(error),
      })
      throw error
    }

    logEvent("spawn", {
      type: "spawn-start", seq: mySeq, file: originalFile, argv: originalArgs,
      childPid: this.pid ?? null, rg, substituted, dump: dumpPath,
    })

    if (this.stdin && typeof this.stdin.write === "function") {
      const stdin = this.stdin
      const origWrite = stdin.write.bind(stdin)
      const origEnd = stdin.end.bind(stdin)
      const capture = (chunk, encoding) => {
        if (chunk === undefined || chunk === null) return
        let buf
        try {
          buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
        } catch { return }
        if (!buf.length) return
        try { appendFileSync(dumpPath, buf) } catch { /* best effort */ }
        logEvent("spawn", { type: "stdin-write", seq: mySeq, bytes: buf.length })
      }
      stdin.write = function guardedWrite(...args) {
        capture(args[0], typeof args[1] === "string" ? args[1] : undefined)
        return origWrite(...args)
      }
      stdin.end = function guardedEnd(...args) {
        if (typeof args[0] !== "function") capture(args[0], typeof args[1] === "string" ? args[1] : undefined)
        return origEnd(...args)
      }
    }

    this.once("close", (code, signal) => {
      logEvent("spawn", {
        type: "spawn-close", seq: mySeq, childPid: this.pid ?? null, code: code ?? null, signal: signal ?? null,
      })
    })
    return started
  }
}

// ---- worker_threads preload propagation ----
// New fast paths run fs sync/promises + native Koffi reads inside worker_threads.
// Inject the CJS preload with `-r` into every Worker (even one constructed with
// an explicit execArgv): `-r` runs for eval workers, where --import is ignored.
function ensureWorkerPreload(execArgv) {
  const arr = Array.isArray(execArgv) ? [...execArgv] : [...process.execArgv]
  for (let i = 0; i < arr.length; i++) {
    const a = arr[i]
    if ((a === "-r" || a === "--require") && arr[i + 1]) {
      try { if (resolve(arr[i + 1]).toLowerCase() === WORKER_PRELOAD_PATH.toLowerCase()) return arr } catch { /* ignore */ }
    } else if (typeof a === "string" && (a.startsWith("-r") || a.startsWith("--require=")) && a.length > 2) {
      const v = a.startsWith("--require=") ? a.slice("--require=".length) : a.slice(2)
      try { if (resolve(v).toLowerCase() === WORKER_PRELOAD_PATH.toLowerCase()) return arr } catch { /* ignore */ }
    }
  }
  arr.unshift("-r", WORKER_PRELOAD_PATH)
  return arr
}

if (LOG_DIR && !globalThis.__PI_FORGE_GUARD_WORKER_PATCHED__) {
  globalThis.__PI_FORGE_GUARD_WORKER_PATCHED__ = true
  const NativeWorker = workerThreads.Worker
  class GuardedWorker extends NativeWorker {
    constructor(filename, options = {}) {
      const next = { ...options, execArgv: ensureWorkerPreload(options.execArgv) }
      super(filename, next)
    }
  }
  try {
    workerThreads.Worker = GuardedWorker
  } catch { /* leave native Worker if the export is frozen */ }
}

// Refresh ESM named-export bindings for CJS builtins patched above.
syncBuiltinESMExports()
