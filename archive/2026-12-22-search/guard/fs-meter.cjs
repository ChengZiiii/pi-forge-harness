// guard/fs-meter.cjs — shared fs read metering + slow-disk injection for
// guard/instrument.mjs (main thread, ESM preload) and
// guard/worker-preload.cjs (worker threads, CJS `-r` preload).
//
// PATCHES (runtime only, product files untouched):
//   node:fs/promises : open/opendir/readdir/readFile + FileHandle.read/readFile/close
//   node:fs sync     : openSync/readSync/closeSync (metered + slow-disk),
//                      fstatSync/lstatSync/statSync/realpathSync(.native) (metered)
//   diagnostics      : optional subscription to 'pi-forge:win-read'
//
// Recursion safety: all logging writes go through fs.appendFileSync using the
// captured original function; every patch calls the captured original. A
// reentrancy flag (`inLog`) prevents a log write from ever being re-logged if
// Node internals route through a patched export. Tests additionally assert
// that zero fs events reference the guard log directory itself.
"use strict";

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const diagnostics = require("node:diagnostics_channel");
const { isMainThread } = require("node:worker_threads");

const orig = {
  openSync: fs.openSync,
  readSync: fs.readSync,
  closeSync: fs.closeSync,
  fstatSync: fs.fstatSync,
  lstatSync: fs.lstatSync,
  statSync: fs.statSync,
  realpathSync: fs.realpathSync,
  realpathNative: typeof fs.realpathSync === "function" ? fs.realpathSync.native : undefined,
  appendFileSync: fs.appendFileSync,
  readFileSync: fs.readFileSync,
  open: fsp.open,
  opendir: fsp.opendir,
  readdir: fsp.readdir,
  readFile: fsp.readFile,
};

let inLog = false;
let logFn = null;

function safeLog(obj) {
  if (!logFn || inLog) return;
  inLog = true;
  try { logFn(obj) } catch { /* guard logging must never break the product */ } finally { inLog = false }
}

function sleepSync(ms) {
  if (!(ms > 0)) return;
  if (!isMainThread) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return;
    } catch { /* fall through to spin */ }
  }
  const end = performance.now() + ms;
  while (performance.now() < end) { /* intentional sync block (slow disk) */ }
}

let installed = false;
let fdPaths = new Map();

function installFsInstrumentation(options = {}) {
  if (installed || globalThis.__PI_FORGE_GUARD_FS_INSTALLED__) return;
  installed = true;
  globalThis.__PI_FORGE_GUARD_FS_INSTALLED__ = true;
  logFn = typeof options.log === "function" ? options.log : null;
  const isSlow = typeof options.isSlow === "function" ? options.isSlow : () => null;
  if (!logFn) return;

  const str = p => typeof p === "string" ? p : p == null ? String(p) : (typeof p === "object" && p.toString ? String(p) : String(p));

  // ---- fs.promises ----
  fsp.open = async function guardedOpen(path, flags, ...rest) {
    const p = str(path)
    safeLog({ type: "open-start", path: p, flags: typeof flags === "string" ? flags : String(flags) })
    let handle
    try {
      handle = await orig.open.call(this, path, flags, ...rest)
      if (handle && typeof handle.fd === "number") fdPaths.set(handle.fd, p)
      safeLog({ type: "open-end", path: p, ok: true, fd: handle && typeof handle.fd === "number" ? handle.fd : undefined })
    } catch (error) {
      safeLog({ type: "open-end", path: p, ok: false, error: error?.code || error?.message || String(error) })
      throw error
    }
    if (handle && typeof handle.read === "function") {
      const origRead = handle.read.bind(handle)
      handle.read = async function guardedRead(...args) {
        const fd = typeof handle.fd === "number" ? handle.fd : undefined
        safeLog({ type: "read-start", path: p, fd })
        const slow = isSlow(p)
        if (slow) {
          safeLog({ type: "slow-delay", path: p, delayMs: slow.delayMs })
          await new Promise(resolve => setTimeout(resolve, slow.delayMs))
        }
        try {
          const res = await origRead(...args)
          safeLog({ type: "read-end", path: p, fd, ok: true, bytesRead: res?.bytesRead ?? null, bytes: res?.bytesRead ?? null })
          return res
        } catch (error) {
          safeLog({ type: "read-end", path: p, fd, ok: false, error: error?.code || error?.message || String(error) })
          throw error
        }
      }
    }
    if (handle && typeof handle.readFile === "function") {
      const origHandleReadFile = handle.readFile.bind(handle)
      handle.readFile = async function guardedHandleReadFile(...args) {
        safeLog({ type: "readfile-start", path: p })
        const slow = isSlow(p)
        if (slow) await new Promise(resolve => setTimeout(resolve, slow.delayMs))
        try {
          const res = await origHandleReadFile(...args)
          safeLog({ type: "readfile-end", path: p, ok: true, bytes: res?.length ?? null })
          return res
        } catch (error) {
          safeLog({ type: "readfile-end", path: p, ok: false, error: error?.code || error?.message || String(error) })
          throw error
        }
      }
    }
    if (handle && typeof handle.close === "function") {
      const origClose = handle.close.bind(handle)
      handle.close = async function guardedClose(...args) {
        const fd = typeof handle.fd === "number" ? handle.fd : undefined
        safeLog({ type: "close", path: p, fd })
        if (fd !== undefined) fdPaths.delete(fd)
        return origClose(...args)
      }
    }
    return handle
  }

  fsp.opendir = async function guardedOpendir(path, ...rest) {
    const p = str(path)
    safeLog({ type: "opendir-start", path: p })
    try {
      const dir = await orig.opendir.call(this, path, ...rest)
      safeLog({ type: "opendir-end", path: p, ok: true })
      return dir
    } catch (error) {
      safeLog({ type: "opendir-end", path: p, ok: false, error: error?.code || error?.message || String(error) })
      throw error
    }
  }

  fsp.readdir = async function guardedReaddir(path, ...rest) {
    const p = str(path)
    safeLog({ type: "readdir-start", path: p })
    try {
      const res = await orig.readdir.call(this, path, ...rest)
      safeLog({ type: "readdir-end", path: p, ok: true, entries: Array.isArray(res) ? res.length : null })
      return res
    } catch (error) {
      safeLog({ type: "readdir-end", path: p, ok: false, error: error?.code || error?.message || String(error) })
      throw error
    }
  }

  fsp.readFile = async function guardedReadFile(path, ...rest) {
    const p = str(path)
    safeLog({ type: "readfile-start", path: p })
    const slow = isSlow(p)
    if (slow) await new Promise(resolve => setTimeout(resolve, slow.delayMs))
    try {
      const res = await orig.readFile.call(this, path, ...rest)
      safeLog({ type: "readfile-end", path: p, ok: true, bytes: res?.length ?? null })
      return res
    } catch (error) {
      safeLog({ type: "readfile-end", path: p, ok: false, error: error?.code || error?.message || String(error) })
      throw error
    }
  }

  // ---- fs sync (openSync/readSync/closeSync: metered + slow-disk) ----
  fs.openSync = function guardedOpenSync(path, flags, mode) {
    const p = str(path)
    safeLog({ type: "open-start", path: p, flags: typeof flags === "string" ? flags : String(flags), sync: true })
    const slow = isSlow(p)
    if (slow) {
      safeLog({ type: "slow-delay", path: p, delayMs: slow.delayMs, sync: true })
      sleepSync(slow.delayMs)
    }
    try {
      const fd = orig.openSync.apply(this, arguments)
      fdPaths.set(fd, p)
      safeLog({ type: "open-end", path: p, ok: true, sync: true, fd })
      return fd
    } catch (error) {
      safeLog({ type: "open-end", path: p, ok: false, sync: true, error: error?.code || error?.message || String(error) })
      throw error
    }
  }

  fs.readSync = function guardedReadSync(fd, buffer, offset, length, position) {
    const p = fdPaths.get(fd) || `fd:${fd}`
    safeLog({ type: "read-start", path: p, sync: true, fd })
    const slow = isSlow(p, fd)
    if (slow) {
      safeLog({ type: "slow-delay", path: p, delayMs: slow.delayMs, sync: true, fd })
      sleepSync(slow.delayMs)
    }
    try {
      const n = orig.readSync.apply(this, arguments)
      safeLog({ type: "read-end", path: p, ok: true, sync: true, fd, bytesRead: n, bytes: n })
      return n
    } catch (error) {
      safeLog({ type: "read-end", path: p, ok: false, sync: true, fd, error: error?.code || error?.message || String(error) })
      throw error
    }
  }

  fs.closeSync = function guardedCloseSync(fd) {
    const p = fdPaths.get(fd) || `fd:${fd}`
    safeLog({ type: "close", path: p, sync: true, fd })
    fdPaths.delete(fd)
    return orig.closeSync.apply(this, arguments)
  }

  // ---- sync metadata (metered only) ----
  fs.fstatSync = function guardedFstatSync(fd) {
    const p = fdPaths.get(fd) || `fd:${fd}`
    safeLog({ type: "fstat", path: p, sync: true, fd })
    return orig.fstatSync.apply(this, arguments)
  }
  fs.lstatSync = function guardedLstatSync(path) {
    safeLog({ type: "lstat", path: str(path), sync: true })
    return orig.lstatSync.apply(this, arguments)
  }
  fs.statSync = function guardedStatSync(path) {
    safeLog({ type: "stat", path: str(path), sync: true })
    return orig.statSync.apply(this, arguments)
  }
  const patchedRealpath = function guardedRealpathSync(path) {
    safeLog({ type: "realpath", path: str(path), sync: true })
    return orig.realpathSync.apply(this, arguments)
  }
  if (orig.realpathNative) {
    patchedRealpath.native = function guardedRealpathNative(path) {
      safeLog({ type: "realpath-native", path: str(path), sync: true })
      return orig.realpathNative.apply(this, arguments)
    }
  }
  fs.realpathSync = patchedRealpath

  // ESM named-import bindings for the patched CJS builtins (no-op in pure CJS threads).
  try {
    const { syncBuiltinESMExports } = require("node:module")
    syncBuiltinESMExports()
  } catch { /* ignore */ }
}

let channelInstalled = false;
function subscribeWinReadChannel(options = {}) {
  if (channelInstalled || globalThis.__PI_FORGE_GUARD_CHANNEL_INSTALLED__) return;
  channelInstalled = true;
  globalThis.__PI_FORGE_GUARD_CHANNEL_INSTALLED__ = true;
  const log = typeof options.log === "function" ? options.log : null;
  const isSlow = typeof options.isSlow === "function" ? options.isSlow : () => null;
  if (!log) return;

  const channel = diagnostics.channel("pi-forge:win-read");
  try {
    channel.subscribe(message => {
      try {
        if (!message || typeof message !== "object") return;
        const ev = message;
        const type = typeof ev.type === "string" ? ev.type : "event";
        const path = typeof ev.path === "string" ? ev.path : String(ev.path ?? "");
        // Standard event names so the guard's open/read/late classifiers see
        // native Koffi reads exactly like fs.promises reads.
        const base = { source: "win-read-channel", path };
        if (ev.ok !== undefined) base.ok = ev.ok;
        if (ev.bytes !== undefined) { base.bytes = ev.bytes; base.bytesRead = ev.bytes; }
        if (type === "open-start" || type === "open-end" || type === "read-start" || type === "read-end" || type === "close") {
          log({ ...base, type });
          if (type === "open-start" || type === "read-start") {
            const slow = isSlow(path);
            if (slow) {
              log({ ...base, type: "slow-delay", delayMs: slow.delayMs, source: "win-read-channel" });
              sleepSync(slow.delayMs);
            }
          }
        } else {
          log({ ...base, type: `win-${type}` })
        }
      } catch { /* observer must never break the publisher */ }
    });
  } catch { /* ignore unavailable diagnostics API */ }
}

module.exports = { installFsInstrumentation, subscribeWinReadChannel, sleepSync, orig }
