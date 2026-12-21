// Async engine runner for the local search seams (change
// fix-search-server-blocking): replaces the per-file `spawnSync(rg)` and the
// fixed 8 MiB sync read buffer with an async spawn whose output is streamed
// (bounded line parser, early kill once the result window is full), a kill
// sequence that escalates TERM→KILL and settles only on a bounded bound (a
// killed child can never outlive its engine-gate slot), and an actual-size
// bounded read that keeps the before/after fstat + realpath identity checks.
// Result/error shapes intentionally mirror the historical spawnSync result
// ({status, stdout, stderr, error}) so the ripgrep→JS fallback gate
// (startupFailed semantics) keeps its exact codes and behavior.
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process"
import { setImmediate as setImmediateTick } from "node:timers"

export interface RgRunResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
  /** Set when the streaming consumer asked for an early stop: the rows it
   * kept are authoritative; status/stdout are intentionally empty. */
  earlyStop?: boolean
}

export interface RgRunOptions {
  /** Per-spawn deadline (historical spawnSync timeout: 10000ms). */
  timeoutMs?: number
  /** stdout+stderr retention cap (historical spawnSync maxBuffer). Only
   * applies when NOT streaming; a streaming consumer owns its own bounds. */
  maxBufferBytes?: number
  /** Abort signal: the child is killed immediately; the wiring settles the
   * search itself from the same signal (never a fake success). */
  signal?: AbortSignal
  /** wiring hook — the caller tracks children so abort/timeout kills every
   * in-flight engine process for THIS search (stop-the-blocker). */
  onChild?: (child: ChildProcess) => void
  /** STREAMING consumer: called per raw stdout chunk (bytes, may split
   * UTF-8 sequences anywhere). `flow` pauses/resumes the child's stdout —
   * a consumer whose downstream is bounded (fixed in-flight window) pauses
   * instead of queueing unbounded bytes. Return true to stop early — the
   * child is killed (TERM → KILL escalation → bounded settle) and the result
   * carries earlyStop with empty stdout/status 0. When set, runRg does NOT
   * retain stdout (no E_RANGE from the historical retention cap). */
  onStdoutData?: (chunk: Buffer, flow: { pause(): void; resume(): void }) => boolean | void
  /** STREAMING consumer: called once after the child closed, BEFORE the run
   * settles — flush a trailing partial line here (it is never dropped). */
  onStdoutEnd?: () => void
  /** Engine-lease release (review round 5): invoked EXACTLY ONCE per run —
   * synchronously when NO child was ever spawned (pre-spawn abort / spawn
   * throw), otherwise at the child's CLOSE (not at the bounded settle). A
   * slot must never be handed back while the child is unconfirmed: the
   * global engine gate counts REAL children (≤8 at every instant). The
   * caller settles bounded and may return long before this fires. */
  releaseOnClose?: () => void
  /** Test seam. */
  spawnFn?: (command: string, args: readonly string[], options?: SpawnOptions) => ChildProcess
}

const joinBuffers = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8")

export async function runRg(
  binary: string,
  args: readonly string[],
  input: Buffer,
  options: RgRunOptions = {},
): Promise<RgRunResult> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const cap = options.maxBufferBytes ?? 32 * 1024 * 1024
  const spawnFn = options.spawnFn ?? spawn
  // Yield before the spawn so a burst of engine starts cannot piggyback on
  // the caller's turn (D2 letting). A cancel delivered DURING the yield means
  // ZERO spawns (review round 4): re-check the signal before spawning.
  await new Promise<void>(resolve => setImmediateTick(resolve))
  // Lease ownership (review round 5): exactly ONE release per run, tied to
  // the child's confirmed death — never to the bounded settle.
  let leaseReleased = false
  const releaseLease = () => {
    if (leaseReleased) return
    leaseReleased = true
    try { options.releaseOnClose?.() } catch { /* a release must never break the run */ }
  }
  if (options.signal?.aborted) {
    releaseLease() // zero spawns: the slot is handed straight back
    return { status: null, stdout: "", stderr: "", error: abortedError() }
  }
  return await new Promise<RgRunResult>(resolve => {
    let child: ChildProcess
    try {
      child = spawnFn(binary, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
    } catch (error) {
      releaseLease() // no child exists to bind the lease to
      resolve({ status: null, stdout: "", stderr: "", error: error instanceof Error ? error : new Error(String(error)) })
      return
    }
    let settled = false
    let outLen = 0, errLen = 0
    let capped = false
    let cappedErr = false
    let stoppedEarly = false
    const out: Buffer[] = []
    const err: Buffer[] = []
    let escalate: ReturnType<typeof setTimeout> | null = null
    let settleBound: ReturnType<typeof setTimeout> | null = null
    // A consumer/parse engine error: the run settles with it only after the
    // killed child actually closed (or the 1s bound) — the engine-gate slot
    // is released at settle time, so the child never outlives its slot.
    let engineErrorResult: RgRunResult | null = null
    const finish = (result: RgRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // NOTE: `escalate` is deliberately NOT cleared here — a kill sequence
      // already in flight must run to completion (SIGKILL after the grace
      // period) even though the run has settled; it is cleared only by the
      // close handler (the child is then confirmed dead).
      if (settleBound) clearTimeout(settleBound)
      resolve(result)
    }
    // Kill sequence (review round 3, probe 6): TERM first, KILL after a short
    // grace if the child ignored it. The RUN settles only on the child's
    // close OR on a hard 1s bound after the first kill — the engine-gate slot
    // is released at settle time, so a killed child can never outlive its
    // slot by more than this bound.
    const killChild = () => {
      try { child.kill() } catch { /* already dead */ }
      if (!escalate) {
        escalate = setTimeout(() => {
          try { child.kill("SIGKILL") } catch { /* already dead */ }
        }, 250)
        escalate.unref?.()
      }
    }
    // The hard bound carries the SAME result the close handler would have
    // produced for this stop reason (never a fake success).
    const armSettleBound = (result: RgRunResult) => {
      if (!settleBound) {
        settleBound = setTimeout(() => finish(result), 1000)
        settleBound.unref?.()
      }
    }
    const timer = setTimeout(() => {
      // Timeout is a KILL, not a detach (historical spawnSync timeout kills).
      killChild()
      armSettleBound({ status: null, stdout: joinBuffers(out), stderr: joinBuffers(err), error: timedOutError(timeoutMs) })
    }, timeoutMs)
    timer.unref?.()
    const onAbort = () => {
      killChild()
      armSettleBound({ status: null, stdout: joinBuffers(out), stderr: joinBuffers(err), error: abortedError() })
    }
    if (options.signal) {
      if (options.signal.aborted) onAbort()
      else options.signal.addEventListener("abort", onAbort, { once: true })
    }
    child.on("error", error => {
      finish({ status: null, stdout: joinBuffers(out), stderr: joinBuffers(err), error })
    })
    const flow = {
      pause: () => { try { child.stdout?.pause() } catch { /* closing */ } },
      resume: () => { try { child.stdout?.resume() } catch { /* closing */ } },
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      // Late stdout after the run settled (the timeout-kill backstop can
      // deliver trailing bytes) must never reach the consumer: the stream
      // may already be disposed, and a settled run owns nothing further.
      if (settled) return
      if (options.onStdoutData) {
        let stop = false
        try {
          stop = options.onStdoutData(chunk, flow) === true
        } catch (error) {
          // A consumer parse failure is a loud engine error, never a silent
          // truncation — and the run settles only after the killed child
          // closed (or the 1s bound), so the child never outlives its slot.
          engineErrorResult = { status: null, stdout: "", stderr: joinBuffers(err), error: error instanceof Error ? error : new Error(String(error)) }
          killChild()
          armSettleBound(engineErrorResult)
          return
        }
        if (stop) {
          stoppedEarly = true
          killChild()
          armSettleBound({ status: 0, stdout: "", stderr: joinBuffers(err), earlyStop: true })
        }
        return
      }
      outLen += chunk.length
      if (outLen <= cap) out.push(chunk)
      else {
        capped = true
        killChild()
        armSettleBound({ status: null, stdout: joinBuffers(out), stderr: joinBuffers(err), error: rangeError(cap) })
      }
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      errLen += chunk.length
      if (errLen <= cap) err.push(chunk)
      else cappedErr = true
    })
    child.on("close", code => {
      if (options.signal) options.signal.removeEventListener("abort", onAbort)
      // The child is confirmed dead here — the kill escalation may stand down.
      if (escalate) { clearTimeout(escalate); escalate = null }
      // The lease releases at the FIRST observable fact of death — close —
      // even when the bounded settle already returned to the caller (review
      // round 5: the slot never outlives the child, and never returns while
      // the child lives).
      releaseLease()
      // The run already settled (bounded bound fired): nothing more to
      // deliver — in particular no SECOND flush of the trailing line.
      if (settled) return
      // A consumer engine error result is authoritative for this run.
      if (engineErrorResult) { finish(engineErrorResult); return }
      // Streaming flush FIRST: the final partial line must reach the
      // consumer before the run settles (it is never dropped).
      if (options.onStdoutData) {
        try { options.onStdoutEnd?.() } catch { /* consumer flush must not break the run */ }
        if (!signalAborted()) {
          if (stoppedEarly) finish({ status: 0, stdout: "", stderr: joinBuffers(err), earlyStop: true })
          else finish({ status: code, stdout: "", stderr: joinBuffers(err) })
          return
        }
      }
      if (capped || cappedErr) {
        finish({ status: null, stdout: joinBuffers(out), stderr: joinBuffers(err), error: rangeError(cap) })
        return
      }
      if (options.signal?.aborted) {
        finish({ status: null, stdout: joinBuffers(out), stderr: joinBuffers(err), error: abortedError() })
        return
      }
      finish({ status: code, stdout: joinBuffers(out), stderr: joinBuffers(err) })
    })
    const signalAborted = () => options.signal?.aborted === true
    options.onChild?.(child)
    // The engine reads the search target's BYTES from stdin — never a path.
    child.stdin?.on("error", () => { /* EPIPE when rg dies early; close settles */ })
    child.stdin?.end(input)
  })
}

function timedOutError(timeoutMs: number): Error {
  const error = new Error(`spawn rg ETIMEDOUT (engine deadline ${timeoutMs}ms)`)
  error.name = "Error"
  ;(error as NodeJS.ErrnoException).code = "ETIMEDOUT"
  return error
}
function rangeError(cap: number): Error {
  const error = new Error(`spawn rg output exceeded ${cap} bytes`)
  ;(error as NodeJS.ErrnoException).code = "E_RANGE"
  return error
}
function abortedError(): Error {
  const error = new Error("The operation was aborted")
  error.name = "AbortError"
  return error
}

// ---------------------------------------------------------------------------
// Streaming line parser: byte-level, UTF-8-split-safe
// ---------------------------------------------------------------------------

export interface ByteLineSplitter {
  /** Feed one raw stdout chunk. Returns true when the consumer asked for an
   * early stop (complete this line, then stop feeding). */
  push(chunk: Buffer): boolean
  /** Flush the trailing partial line (call once after the child closed).
   * Returns true when the consumer asked for an early stop. */
  flush(): boolean
}

/**
 * Splits rg stdout into LINES at the byte level: multi-byte UTF-8 sequences
 * split across chunks are never mangled (whole lines are buffered as bytes
 * and decoded only when complete), and a trailing line without its newline
 * is delivered by flush().
 *
 * Streaming mode (review round 4): a legal dense line's `--json` event can
 * exceed any fixed buffer (1.4 MB line → ~73 MB event), so a line growing
 * past `inlineMaxBytes` is handed to `onOversizedChunk` incrementally — the
 * buffered prefix once, then each raw piece, then `(empty, true)` at the
 * newline — and is never accumulated on this side. The consumer owns the
 * bounded extraction (fixed window into the worker). Without a streaming
 * consumer the historical loud guard applies (a line past maxLineBytes
 * throws; it is never silently truncated).
 */
export function createByteLineSplitter(
  onLine: (line: string) => boolean | void,
  opts: { maxLineBytes?: number; inlineMaxBytes?: number; onOversizedChunk?: (chunk: Buffer, last: boolean) => void } = {},
): ByteLineSplitter {
  const maxLineBytes = opts.maxLineBytes ?? 64 * 1024 * 1024
  const inlineMax = opts.inlineMaxBytes ?? maxLineBytes
  const onOversized = opts.onOversizedChunk
  let lineBuf: Buffer[] = []
  let lineLen = 0
  let stopped = false
  let streaming = false
  const deliver = (lineBytes: Buffer): boolean => {
    const line = lineBytes.toString("utf8")
    return onLine(line) === true
  }
  const endStreamingLine = (): boolean => {
    streaming = false
    onOversized?.(Buffer.alloc(0), true)
    return false
  }
  return {
    push(chunk) {
      if (stopped) return true
      let start = 0
      for (;;) {
        const nl = chunk.indexOf(10, start)
        const piece = nl === -1 ? chunk.subarray(start) : chunk.subarray(start, nl)
        if (piece.length > 0) {
          if (streaming) {
            onOversized?.(piece, false)
          } else {
            lineBuf.push(piece)
            lineLen += piece.length
            if (onOversized && lineLen > inlineMax) {
              streaming = true
              onOversized(Buffer.concat(lineBuf), false)
              lineBuf = []
              lineLen = 0
            } else if (lineLen > maxLineBytes) {
              stopped = true
              throw new Error(`rg stdout line exceeded ${maxLineBytes} bytes`)
            }
          }
        }
        if (nl === -1) break
        start = nl + 1
        if (streaming) {
          if (endStreamingLine()) { stopped = true; return true }
        } else {
          const lineBytes = lineBuf.length === 1 ? lineBuf[0]! : Buffer.concat(lineBuf)
          lineBuf = []
          lineLen = 0
          if (deliver(lineBytes)) {
            stopped = true
            return true
          }
        }
      }
      return false
    },
    flush() {
      if (stopped) return stopped
      if (streaming) return endStreamingLine()
      if (lineBuf.length === 0) return stopped
      const lineBytes = lineBuf.length === 1 ? lineBuf[0]! : Buffer.concat(lineBuf)
      lineBuf = []
      lineLen = 0
      return deliver(lineBytes)
    },
  }
}

// ---------------------------------------------------------------------------
// D4 — actual-size bounded read with unchanged identity checks
// ---------------------------------------------------------------------------

export interface ReadBoundedOpen {
  /** node:fs/promises open (test seam). */
  (path: string, flags: string): Promise<{ stat(options: { bigint: true }): Promise<{ isFile(): boolean; size: bigint; ino: bigint; dev: bigint }>; read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>; close(): Promise<void> }>
}

export interface ReadBoundedSeams {
  open: ReadBoundedOpen
  realpath(path: string): Promise<string>
}

/**
 * Read one search target by its ACTUAL size within the per-file cap (never a
 * fixed oversized buffer), preserving the read identity protocol: open →
 * before fstat (+realpath) → read → after fstat (+realpath) → identity must
 * match or the search fails loudly ("Search target changed"). An over-cap
 * file returns the cap+1 sentinel buffer exactly like the sync seam did, so
 * the existing oversized-skip disclosure downstream is unchanged.
 */
export async function readBounded(seams: ReadBoundedSeams, path: string, maxBytes: number, expected?: { ino?: bigint; dev?: bigint }, check = () => {}): Promise<Buffer> {
  check()
  const fd = await seams.open(path, "r")
  try {
    const [before, initialPath] = await Promise.all([fd.stat({ bigint: true }), seams.realpath(path)])
    if (!before.isFile() || (expected?.ino !== undefined && (expected.ino !== before.ino || expected.dev !== before.dev)) || initialPath !== path) throw new Error("Search target changed before read")
    if (before.size > maxBytes) return Buffer.alloc(maxBytes + 1)
    // D4: allocate the file's ACTUAL size (+1 to detect growth during the
    // read), not the per-file cap.
    const bytes = Buffer.allocUnsafe(Number(before.size) + 1)
    // Loop the read: a single read call may return fewer bytes than asked
    // (short read) — the buffer is only "complete" when the loop filled it
    // or the file said EOF, never from one call's return alone.
    let total = 0
    for (;;) {
      check()
      const { bytesRead } = await fd.read(bytes, total, bytes.length - total, total)
      if (bytesRead <= 0) break
      total += bytesRead
      if (total >= bytes.length) break
    }
    const [after, finalPath] = await Promise.all([fd.stat({ bigint: true }), seams.realpath(path)])
    // A file that grew past the cap mid-read is OVERSIZED, not complete —
    // the prefix must never pass as the whole file (sentinel = skip).
    if (after.size > maxBytes) return Buffer.alloc(maxBytes + 1)
    // Shrink or identity change during the read fails loudly (TOCTOU guard).
    if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || finalPath !== path) throw new Error("Search target changed")
    return bytes.subarray(0, Math.min(total, Number(before.size)))
  } finally {
    await fd.close()
  }
}
