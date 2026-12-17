// Shared lifecycle owner: one FIFO operation scheduler, the per-host-session
// owner registry, execution tickets/tombstones (via the pure correlator),
// per-owner cleanup barriers, and the single bounded final close (design
// D1/D3/D4/D5). Pure module: no host imports; clock and backend injectable.

import { randomUUID } from "node:crypto"
import { ExecutionCorrelator, type CorrelationResult, type DeletedNotice, type TerminalNotice } from "./event-correlator.js"

/** The subset of ComputerSession the manager may touch (structural seam). */
export type OwnerLike = {
  invalidateTarget(): void
  lifecycleActive?: boolean
  restarted: boolean
  restartReason: "crash" | "session-ended"
}

/** The transport owner the manager drives through the same FIFO slot. */
export type BackendLike = {
  call(tool: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  /** Non-blocking liveness for the close path (false ⇒ no end_session wait). */
  isAlive(): boolean
  kill(): void
}

export type OwnerRecord = {
  readonly sessionID: string
  /** Plugin-owned driver label (never a raw prompt / model-supplied value). */
  readonly label: string
  readonly handle: OwnerLike
  /** Execution key owning the admitted backend lifecycle; set by admission only. */
  activeExecution: string | null
  latestAdmittedSeq?: number
}

export type AdmitOptions = {
  /** Host/tool cancellation (v1 ctx.abort or v2 ctx.signal, 或 {aborted}). */
  signal?: { readonly aborted: boolean }
  /** Queue admission bound; default 30_000 ms (spec: computer-use). */
  queueTimeoutMs?: number
}

/** Explicit operation lease: the token a queued work fn receives; nested
 * session calls carrying THE SAME object skip re-queueing. No shared
 * counter — a second concurrent operation can never reuse the first's slot. */
export type OperationLease = { readonly id: number }

type QueueItem = {
  run: () => unknown
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  lease: OperationLease
  done: boolean
  signal?: { readonly aborted: boolean }
  deadlineAt: number
  timer?: ReturnType<typeof setTimeout>
}

export type ManagerDeps = {
  now?: () => number
  log?: (line: string) => void
}

const QUEUE_TIMEOUT_MS = 30_000
const CLOSE_DEADLINE_MS = 10_000
const CORRELATION_WAIT_MS = 2_000

export class LifecycleManager {
  readonly correlator = new ExecutionCorrelator()
  legacyEvents = false
  private deletedOwners = new Set<string>()
  private owners = new Map<string, OwnerRecord>()
  private items: QueueItem[] = []
  private pumping = false
  private tombstones = new Set<string>()
  private pendingCleanup = new Set<string>()
  private retiredOwners = new Set<OwnerRecord>()
  private state: "OPEN" | "CLOSING" | "CLOSED" = "OPEN"
  private closePromise: Promise<void> | null = null
  private leaseSeq = 0
  private readonly now: () => number
  private readonly log: ((line: string) => void) | undefined
  private cleanupFindings: string[] = []
  private reportCleanup(line: string): void {
    this.cleanupFindings.push(line)
    if (this.cleanupFindings.length > 20) this.cleanupFindings.shift()
    this.log?.(line)
  }

  private readonly backend: BackendLike | null
  constructor(
    backend: BackendLike | null,
    deps: ManagerDeps = {},
  ) {
    this.backend = backend
    this.now = deps.now ?? (() => Date.now())
    this.log = deps.log
  }

  /** Per-host-session owner record; missing/empty id ⇒ null (fail closed). */
  ensureOwner(sessionID: string | undefined, handle: OwnerLike): OwnerRecord | null {
    if (!sessionID || this.deletedOwners.has(sessionID) || this.state !== "OPEN") return null
    let rec = this.owners.get(sessionID)
    if (!rec) {
      rec = { sessionID, label: `cu-${randomUUID()}`, handle, activeExecution: null }
      this.owners.set(sessionID, rec)
    }
    return rec
  }

  owner(sessionID: string | undefined): OwnerRecord | null {
    return sessionID ? this.owners.get(sessionID) ?? null : null
  }

  /** Register the execution ticket BEFORE the permission wait (D3). */
  registerExecution(sessionID: string | undefined, messageID: string | undefined): void {
    if (!sessionID || !messageID) return
    this.correlator.registerPending(sessionID, messageID)
  }

  isTombstoned(executionKey: string): boolean {
    return this.tombstones.has(executionKey)
  }

  /**
   * Admit a COMPLETE tool operation (resolve → action → capture_after) into
   * the global FIFO slot. Permission waits happen OUTSIDE, before calling
   * this. Correlation gates admission (no join ⇒ fail closed, no dispatch);
   * inside the slot the tombstone/owner state is rechecked, an older active
   * execution is retired first, and the work receives an explicit lease.
   */
  async admit<T>(
    sessionID: string | undefined,
    messageID: string | undefined,
    work: (lease: OperationLease) => Promise<T>,
    opts: AdmitOptions = {},
  ): Promise<T> {
    if (this.state !== "OPEN") throw new Error(`plugin is ${this.state.toLowerCase()}; no further operations are admitted`)
    if (!sessionID) throw new Error("missing_session_id: no usable host session identity (fail closed)")
    if (!messageID) throw new Error("missing_message_id: no host message identity to correlate (fail closed)")
    const owner = this.owners.get(sessionID)
    if (!owner) throw new Error("missing_session_id: no owner state for this host session (fail closed)")
    if (opts.signal?.aborted) throw new Error("cancelled before admission")

    // Correlation gate — outside the slot, with a bounded wait.
    const joined: CorrelationResult = this.legacyEvents
      ? { status: "matched", executionKey: `legacy:${sessionID}`, seq: 0 }
      : await this.correlator.correlate(sessionID, messageID, CORRELATION_WAIT_MS)
    const executionKey = this.expectJoin(joined, messageID)
    if (this.state !== "OPEN") throw new Error("plugin closed while waiting for correlation")
    if (this.tombstones.has(executionKey)) throw new Error(`execution_ended: ${executionKey} is closed to further work`)
    if (opts.signal?.aborted) throw new Error("cancelled before admission")

    // FIFO admission: the item starts only when earlier siblings settle.
    const lease: OperationLease = { id: ++this.leaseSeq }
    const result = await new Promise<unknown>((resolve, reject) => {
      const item: QueueItem = {
        run: async () => {
          if (opts.signal?.aborted) throw new Error("cancelled before admission")
          if (!this.legacyEvents) {
            const current = await this.correlator.correlate(sessionID, messageID, 0)
            if (this.expectJoin(current, messageID) !== executionKey) throw new Error("stale_execution: correlation changed while queued")
          }
          const seq = joined.status === "matched" ? joined.seq : 0
          if (seq < (owner.latestAdmittedSeq ?? 0)) throw new Error("execution_ended: older execution cannot replace a newer admitted lifecycle")
          owner.latestAdmittedSeq = seq
          return this.runInsideSlot(owner, executionKey, work, lease)
        },
        resolve,
        reject,
        lease,
        done: false,
        ...(opts.signal ? { signal: opts.signal } : {}),
        deadlineAt: this.now() + (opts.queueTimeoutMs ?? QUEUE_TIMEOUT_MS),
      }
      item.timer = setTimeout(() => {
        if (item.done) return
        item.done = true
        this.dropItem(item)
        reject(new Error("queue_timeout: the desktop-operation slot stayed busy for 30s"))
      }, opts.queueTimeoutMs ?? QUEUE_TIMEOUT_MS)
      item.timer.unref?.()
      this.items.push(item)
      this.pump()
    })
    return result as T
  }

  /** One directly-serialized MCP request (standalone `call` path). */
  enqueueDirect<T>(run: () => Promise<T>, cleanup = false): Promise<T> {
    if (this.state !== "OPEN") return Promise.reject(new Error(`plugin is ${this.state.toLowerCase()}; no further operations are admitted`))
    const lease: OperationLease = { id: ++this.leaseSeq }
    return new Promise<T>((resolve, reject) => {
      const item: QueueItem = {
        run: () => run(),
        resolve: (v) => resolve(v as T),
        reject,
        lease,
        done: false,
        deadlineAt: cleanup ? Infinity : this.now() + QUEUE_TIMEOUT_MS,
      }
      if (!cleanup) {
        item.timer = setTimeout(() => {
          if (item.done) return
          item.done = true
          this.dropItem(item)
          reject(new Error("queue_timeout: the desktop-operation slot stayed busy for 30s"))
        }, QUEUE_TIMEOUT_MS)
        item.timer.unref?.()
      }
      this.items.push(item)
      this.pump()
    })
  }

  /** The lease currently held inside the slot (nested calls match by it). */
  currentLease(): OperationLease | null {
    return this.inSlotLease
  }

  private inSlotLease: OperationLease | null = null

  // ── host-event handling (wired from the plugin's subscriptions) ──────────

  handleTerminal(notice: TerminalNotice): void {
    if (this.state !== "OPEN") return
    if (notice.executionKey === null || !notice.reliable) {
      this.log?.(`terminal ${notice.kind} on ${notice.sessionID} is reduced (unobserved span or seq gap); cleanup skipped`)
      return
    }
    // Execution-level tombstone: late approvals/work for it never dispatch.
    this.tombstones.add(notice.executionKey)
    const owner = this.owners.get(notice.sessionID)
    if (!owner) return
    // Only the execution that OWNS the backend lifecycle gets the barrier;
    // a late terminal for a retired elder cannot touch the newer one.
    if (owner.activeExecution !== notice.executionKey) return
    this.enqueueOwnerCleanup(owner, notice.executionKey)
  }

  handleDeleted(notice: DeletedNotice): void {
    this.deletedOwners.add(notice.sessionID)
    const owner = this.owners.get(notice.sessionID)
    if (!owner) return
    if (owner.activeExecution) this.tombstones.add(owner.activeExecution)
    this.retiredOwners.add(owner)
    if (owner.activeExecution) this.enqueueOwnerCleanup(owner, owner.activeExecution)
    this.owners.delete(notice.sessionID)
  }

  /** Duplicate cleanup coalesces per owner/execution (FIFO, no starvation). */
  private enqueueOwnerCleanup(owner: OwnerRecord, executionKey: string): void {
    const dedupeKey = `${owner.sessionID}#${executionKey}`
    if (this.pendingCleanup.has(dedupeKey)) return
    this.pendingCleanup.add(dedupeKey)
    void this.enqueueDirect(async () => {
      try {
        this.pendingCleanup.delete(dedupeKey)
        if (owner.activeExecution !== executionKey) return
        owner.activeExecution = null
        const wasActive = owner.handle.lifecycleActive !== false
        owner.handle.invalidateTarget()
        if (wasActive && this.backend?.isAlive()) {
          await this.backend.call("end_session", { session: owner.label }, 10_000)
        }
      } catch (err) {
        // Cleanup failure stays visible; the shared child survives (spec).
        this.reportCleanup(`cleanup for ${owner.sessionID} failed: ${(err as Error).message}`)
        this.pendingCleanup.delete(dedupeKey)
      }
    }, true).catch((error) => {
      this.pendingCleanup.delete(dedupeKey)
      this.log?.(`cleanup cancelled for ${owner.sessionID}: ${String(error)}`)
    })
  }

  // ── final bounded close (D5) ─────────────────────────────────────────────

  /** Idempotent: every caller awaits the same close outcome. One 10s bound. */
  close(deadlineMs = CLOSE_DEADLINE_MS): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.state = "CLOSING" // marked BEFORE any await
    this.closePromise = this.doClose(deadlineMs)
    return this.closePromise
  }

  private async doClose(deadlineMs: number): Promise<void> {
    const startedAt = this.now()
    const budgetLeft = () => Math.max(1, deadlineMs - (this.now() - startedAt))
    this.correlator.abortAll("plugin closed")
    // Reject queued-but-unstarted work, then drain admitted in-flight work.
    for (const item of this.items) {
      if (!item.done) {
        item.done = true
        item.timer && clearTimeout(item.timer)
        item.reject(new Error("cancelled: plugin is closing"))
      }
    }
    this.items = []
    const wallDeadline = Date.now() + deadlineMs
    let poll: ReturnType<typeof setInterval> | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const drain = this.pumping ? new Promise<void>((resolve) => {
      poll = setInterval(() => { if (!this.pumping) resolve() }, 5)
    }) : Promise.resolve()
    try {
      await Promise.race([drain, new Promise<void>((resolve) => { deadline = setTimeout(resolve, deadlineMs) })])
    } finally {
      if (poll) clearInterval(poll)
      if (deadline) clearTimeout(deadline)
    }
    // Bounded named cleanup for known active labels while time remains.
    if (this.backend?.isAlive()) {
      for (const owner of [...this.owners.values(), ...this.retiredOwners]) {
        if (Date.now() >= wallDeadline || this.now() - startedAt >= deadlineMs) break
        if (!owner.activeExecution || owner.handle.lifecycleActive === false) continue
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            this.backend.call("end_session", { session: owner.label }, Math.min(5_000, budgetLeft())),
            new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(1, Math.min(budgetLeft(), wallDeadline - Date.now()))) }),
          ])
        } catch (error) {
          this.reportCleanup(`final cleanup for ${owner.sessionID} failed: ${String(error)}`)
        } finally { if (timer) clearTimeout(timer) }
      }
    }
    this.backend?.kill()
    for (const owner of this.owners.values()) owner.handle.invalidateTarget()
    this.owners.clear()
    this.retiredOwners.clear()
    this.state = "CLOSED"
  }

  /** Support surface: correlator + lifecycle state for diagnostics. */
  diagnostic(sessionID: string | undefined): { state: "OPEN" | "CLOSING" | "CLOSED"; reduced: boolean; reason: string | null; cleanupFindings: string[] } {
    const d = this.legacyEvents ? { reduced: true, reason: "v1 has no reliable execution correlation; deletion/unload cleanup only" } : sessionID ? this.correlator.diagnostic(sessionID) : { reduced: true, reason: "execution cleanup requires an observed durable span and exact message correlation" }
    return { state: this.state, ...d, cleanupFindings: [...this.cleanupFindings] }
  }

  private async runInsideSlot<T>(owner: OwnerRecord, executionKey: string, work: (lease: OperationLease) => Promise<T>, lease: OperationLease): Promise<T> {
    // Recheck inside the slot: closed, cancelled, superseded, or ended.
    if (this.state !== "OPEN") throw new Error("plugin closed before the operation started")
    if (this.tombstones.has(executionKey)) throw new Error(`execution_ended: ${executionKey} closed before admission`)
    if (!this.owners.has(owner.sessionID)) throw new Error("stale_owner: the host session was deleted")
    // A2 admitted before A1's terminal: retire the elder under this slot
    // first — end its lifecycle and invalidate before the new epoch starts.
    if (owner.activeExecution && owner.activeExecution !== executionKey) {
      const elder = owner.activeExecution
      this.tombstones.add(elder)
      owner.activeExecution = null
      const wasActive = owner.handle.lifecycleActive !== false
      owner.handle.invalidateTarget()
      if (wasActive && this.backend?.isAlive()) {
        try {
          await this.backend.call("end_session", { session: owner.label }, 10_000)
        } catch (err) {
          this.reportCleanup(`retirement of ${elder} for ${owner.sessionID} failed: ${(err as Error).message}`)
        }
      }
    }
    if (this.state !== "OPEN" || this.tombstones.has(executionKey) || this.owners.get(owner.sessionID) !== owner) throw new Error("execution_ended: execution closed during lifecycle retirement")
    owner.activeExecution = executionKey
    this.inSlotLease = lease
    try {
      return await work(lease)
    } finally {
      this.inSlotLease = null
    }
  }

  private expectJoin(joined: CorrelationResult, messageID: string): string {
    if (joined.status === "matched") return joined.executionKey
    const reason = joined.status === "reduced" ? joined.reason : "no host events correlated in time"
    throw new Error(`un correlated_execution: ${messageID} — ${reason}; dispatch fails closed (computer_status still works)`)
  }

  private dropItem(item: QueueItem): void {
    const i = this.items.indexOf(item)
    if (i >= 0) this.items.splice(i, 1)
  }

  private pump(): void {
    if (this.pumping) return
    this.pumping = true
    void (async () => {
      while (this.items.length) {
        const item = this.items[0]
        this.items.shift()
        if (item.done) continue
        item.timer && clearTimeout(item.timer)
        if (this.now() >= item.deadlineAt) {
          item.done = true
          item.reject(new Error("queue_timeout: admission deadline elapsed"))
          continue
        }
        if (item.signal?.aborted) {
          item.done = true
          item.reject(new Error("cancelled while queued"))
          continue
        }
        if (this.state !== "OPEN") {
          item.done = true
          item.reject(new Error("cancelled: plugin is closing"))
          continue
        }
        try {
          const value = await item.run()
          item.done = true
          item.resolve(value)
        } catch (err) {
          item.done = true
          item.reject(err as Error)
        }
      }
      this.pumping = false
    })()
  }

}
