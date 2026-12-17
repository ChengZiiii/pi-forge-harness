// Bounded scheduler for search file scans (change fix-search-server-blocking,
// D2): a fixed PER-CALL cap keeps one search polite, and a fixed PROCESS-WIDE
// cap keeps N concurrent searches (every directory instance, every session)
// inside one shared budget — no unbounded per-call × parallel-search growth.
// Both are plain counters over async jobs; every admission boundary yields
// the event loop via setImmediate so server work interleaves (probe P1:
// create RTT 6-10ms and health p50 1.3-5ms during searches at these caps).
import { setImmediate as setImmediateTick } from "node:timers"

export interface ScanLimiter {
  /** Queue one job; resolves when the job settles successfully, REJECTS with
   * the job's error otherwise (a query error like an invalid regex must keep
   * its historical semantics: it terminates the search, not silently). */
  run(job: () => Promise<void>): Promise<void>
  /** Resolve when every queued/running job of THIS call has settled. */
  drain(): Promise<void>
  /** Stop admitting new jobs; queued jobs settle immediately WITHOUT running;
   * running jobs keep running (the walker stops queueing). Safe twice. */
  stop(): void
  /** True once stop() was called (the walker checks between entries). */
  readonly stopped: boolean
}

interface PendingEntry {
  job: () => Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

// The process-wide budget is genuinely process-wide: a module-level counter
// shared by every limiter instance (every concurrent search call, every
// directory instance of the plugin). Releases wake EVERY blocked instance's
// re-pump, so no limiter can starve behind another. Each limiter registers
// AT MOST ONE waiter at a time (flag-guarded) — re-pumping is driven by the
// release loop, never by per-pump re-registration, so wake traffic stays
// linear in the number of blocked searches, not quadratic in queue events.
let processInFlight = 0
const processWaiters: (() => void)[] = []

export function createScanLimiter(perCall = SEARCH_SCAN_CONCURRENCY, processWide = SEARCH_PROCESS_SCAN_BUDGET): ScanLimiter {
  const pending: PendingEntry[] = []
  let inFlight = 0
  let stopped = false
  const idleWaiters: (() => void)[] = []
  // At most one outstanding process-waiter per limiter instance.
  let processWaiterRegistered = false
  const onProcessSlot = () => {
    processWaiterRegistered = false
    pump()
  }

  const notifyIdle = () => {
    if (pending.length === 0 && inFlight === 0) {
      for (const w of idleWaiters.splice(0)) w()
    }
  }
  const pump = () => {
    // Admission boundary: a queued job starts only when BOTH the per-call cap
    // and the shared process-wide budget have room. The setImmediate tick
    // keeps the start of heavy work off the caller's current turn.
    while (!stopped && inFlight < perCall && processInFlight < processWide && pending.length > 0) {
      const entry = pending.shift()!
      inFlight++
      processInFlight++
      void runEntry(entry)
    }
    if (!stopped && pending.length > 0 && inFlight < perCall && processInFlight >= processWide) {
      // Blocked ONLY by the shared budget (per-call releases re-pump via
      // runEntry's finally by themselves) — register THE waiter once.
      if (!processWaiterRegistered) {
        processWaiterRegistered = true
        processWaiters.push(onProcessSlot)
      }
    }
    notifyIdle()
  }
  const runEntry = async (entry: PendingEntry) => {
    try {
      await new Promise<void>(resolve => setImmediateTick(resolve))
      await entry.job()
      entry.resolve()
    } catch (error) {
      entry.reject(error)
    } finally {
      inFlight--
      processInFlight--
      for (const w of processWaiters.splice(0)) w()
      pump()
      notifyIdle()
    }
  }

  return {
    run(job) {
      if (stopped) return Promise.resolve()
      return new Promise<void>((resolve, reject) => {
        pending.push({ job, resolve, reject })
        pump()
      })
    },
    drain() {
      if (pending.length === 0 && inFlight === 0) return Promise.resolve()
      return new Promise<void>(resolve => { idleWaiters.push(() => resolve()) })
    },
    stop() {
      stopped = true
      // Flushed, never run: a stopped call settles its queued jobs
      // immediately so drain() cannot hang behind stopped work. The instance
      // also drops out of the shared wakeup list for good.
      for (const entry of pending.splice(0)) entry.resolve()
      notifyIdle()
    },
    get stopped() { return stopped },
  }
}

/** Fixed per-call concurrency cap (probe-selected: P1 measured flat server
 * responsiveness at this shape; keep it small and fixed — never per-file). */
export const SEARCH_SCAN_CONCURRENCY = 4

/** Fixed process-wide budget shared by ALL concurrent searches on this host
 * instance (a parallel search burst cannot multiply the per-call cap). */
export const SEARCH_PROCESS_SCAN_BUDGET = 32

// ---------------------------------------------------------------------------
// Process-wide engine spawn gate: every rg child (grep AND glob seams) holds
// one slot for the life of its spawn, so N concurrent searches cannot
// multiply engine processes without bound. The wait is abort-cancellable: a
// queued search settles immediately on its signal instead of hanging until
// an unrelated search releases a slot.
// ---------------------------------------------------------------------------

/** Fixed process-wide cap on CONCURRENT engine children (rg spawns). */
export const ENGINE_GLOBAL_LIMIT = 8

// Ownership model (single-counting, review round 3): engineSlots is the
// number of FREE slots. acquire either consumes a free slot or queues;
// release increments engineSlots and then transfers freed slots DIRECTLY to
// queued waiters — the transfer consumes the slot (no second increment), so
// engineSlots + live holders == ENGINE_GLOBAL_LIMIT holds at every instant
// and exact acquire/release pairing never drifts.
let engineSlots = ENGINE_GLOBAL_LIMIT
const engineWaiters: { resolve: () => void; reject: (error: Error) => void }[] = []

export function acquireEngineSlot(signal?: AbortSignal): Promise<void> {
  if (engineSlots > 0) {
    engineSlots--
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    let onAbort: (() => void) | null = null
    const entry = {
      // The slot ownership was already transferred by the releaser (it
      // consumed engineSlots); resolving here must NOT touch the counter.
      resolve: () => {
        cleanup()
        resolve()
      },
      reject: (error: Error) => {
        cleanup()
        reject(error)
      },
    }
    const cleanup = () => {
      const idx = engineWaiters.indexOf(entry)
      if (idx >= 0) engineWaiters.splice(idx, 1)
      if (onAbort && signal) signal.removeEventListener("abort", onAbort)
    }
    if (signal) {
      if (signal.aborted) {
        reject(new Error("Search aborted while waiting for an engine slot"))
        return
      }
      onAbort = () => entry.reject(new Error("Search aborted while waiting for an engine slot"))
      signal.addEventListener("abort", onAbort, { once: true })
    }
    engineWaiters.push(entry)
  })
}

export function releaseEngineSlot(): void {
  // One free slot per release; hand it straight to the longest-queued waiter
  // (a transfer, not an admit — the counter was already consumed on their
  // behalf below so the invariant engineSlots + holders == cap is preserved).
  engineSlots++
  while (engineSlots > 0 && engineWaiters.length > 0) {
    engineSlots--
    engineWaiters.shift()!.resolve()
  }
}
