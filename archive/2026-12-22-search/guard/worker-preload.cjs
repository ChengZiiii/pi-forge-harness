// guard/worker-preload.cjs — CJS preload injected into worker_threads via
// execArgv `-r` (eval workers silently ignore `--import` on Node v24.14.0).
// Installs the shared fs metering (sync openSync/readSync/closeSync + metadata
// + fs.promises) and subscribes the product's 'pi-forge:win-read' diagnostics
// channel on this thread so native/Koffi handle reads that never touch
// node:fs are metered and can be slowed on the same timeline.
//
// Recursion safety: log writes use the captured original fs.appendFileSync
// (via fs-meter.orig) plus a reentrancy flag; nothing here calls patched
// exports. The guard log dir is never read by this shim.
"use strict";
if (!globalThis.__PI_FORGE_GUARD_WORKER_PRELOAD__) {
  globalThis.__PI_FORGE_GUARD_WORKER_PRELOAD__ = true;
  const path = require("node:path");
  const { threadId } = require("node:worker_threads");
  const { installFsInstrumentation, subscribeWinReadChannel, orig } = require("./fs-meter.cjs");

  const LOG_DIR = process.env.PI_FORGE_GUARD_LOG_DIR;
  const CONTROL = process.env.PI_FORGE_GUARD_CONTROL;

  if (LOG_DIR) {
    const readLog = path.join(LOG_DIR, `read-${process.pid}-${threadId}.jsonl`);
    let inLog = false;
    const log = obj => {
      if (inLog) return;
      inLog = true;
      try {
        orig.appendFileSync(readLog, JSON.stringify({
          t: performance.timeOrigin + performance.now(),
          pid: process.pid,
          tid: threadId,
          ...obj,
        }) + "\n");
      } catch { /* guard logging must never break the product */ } finally { inLog = false; }
    };
    const readControl = () => {
      if (!CONTROL) return {};
      try { return JSON.parse(orig.readFileSync(CONTROL, "utf8")); } catch { return {}; }
    };
    const isSlow = p => {
      const ctl = readControl();
      const slow = ctl && ctl.slow;
      if (!slow || !(slow.delayMs > 0)) return null;
      if (typeof slow.substring === "string" && slow.substring.length > 0) {
        if (!String(p).toLowerCase().includes(slow.substring.toLowerCase())) return null;
      }
      return slow;
    };
    installFsInstrumentation({ log, isSlow });
    subscribeWinReadChannel({ log, isSlow });
  }
}
