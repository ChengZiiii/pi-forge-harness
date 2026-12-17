// Streaming rg --json output pipeline (change fix-search-server-blocking,
// review round 4): a legal dense line's event can exceed ANY fixed buffer
// (a 1.4 MB line produces a ~73 MB event), so lines over the inline
// threshold are extracted INCREMENTALLY — their raw bytes cross to the
// worker in bounded, backpressured chunks (fixed in-flight window; the
// child's stdout is paused when the window is full), the worker's structural
// tokenizer keeps only what the historical row mapping kept (line_number,
// absolute_offset, first 2000 chars of text, first 100 submatches), and NO
// full event is ever buffered on either side. There is deliberately NO
// host JSON.parse fallback: if the worker dies mid-stream the search fails
// loudly (query error) instead of silently missing a row. Pure core — the
// wiring injects parseInline/extract, tests drive it directly.
import { createByteLineSplitter } from "./search-engine.js"
import type { SearchMatch } from "./search-authorized.js"

/** Fixed in-flight rgfeed window (review round 4): chunks beyond the window
 * wait in a bounded backlog and the stdout flow is PAUSED — the event bytes
 * are never all queued as messages. */
export const RG_FEED_WINDOW = 8

/** Hard bound on the backlog (a wedged worker that never acks fails the
 * stream instead of buffering without limit). */
export const RG_FEED_BACKLOG_LIMIT = 256

export interface RgJsonStreamSeams {
  /** Small lines parse inline (historical mapping). */
  parseInline(line: string): SearchMatch | null
  /** Engine-unique stream id (concurrent greps never share state). */
  openStream(): number
  /** Feed one chunk of an oversized event. The first call carries
   * open=true, the last last=true and resolves with the row. */
  extract(id: number, chunk: Buffer | null, last: boolean, open: boolean): Promise<SearchMatch | null>
  /** Release the worker-side stream context (dispose/disconnect paths).
   * Fire-and-forget: the host session is already dead when this runs; the
   * implementation never blocks and carries its own rejection handling. */
  cancel?(id: number): void | Promise<void>
}

export interface RgJsonStream {
  /** Feed one raw stdout chunk. `flow` pauses/resumes the child's stdout
   * when the worker feed window is saturated (real backpressure — the 73 MB
   * of a giant event is never queued as messages). */
  push(chunk: Buffer, flow?: { pause(): void; resume(): void }): void
  /** Flush the trailing partial line (runRg calls this on close, before the
   * run settles). */
  endStream(): void
  /** Await every in-flight extraction and return the collected rows.
   * Rejects when the worker died mid-stream (loud, never partial-as-success). */
  finish(): Promise<SearchMatch[]>
  /** Drain without surfacing errors (engine-switch paths). */
  dispose(): Promise<void>
}

export function createRgJsonStream(seams: RgJsonStreamSeams): RgJsonStream {
  const matches: SearchMatch[] = []
  const tracking: Promise<unknown>[] = []
  // ALL pending stream ids, each from openStream until its final feed
  // SETTLES (review round 5): dispose must invalidate EVERY one of them —
  // two oversized lines can have two pending finals at once.
  const activeIds = new Map<number, { opened: boolean; done: boolean }>()
  // The CURRENT oversized line's id (only it may receive feed chunks).
  let currentId: number | null = null
  let inflight = 0
  let paused = false
  let failed: Error | null = null
  let ended = false
  const backlog: { chunk: Buffer | null; last: boolean }[] = []
  // The stdout flow handle arrives with push() but oversized-piece callbacks
  // fire from inside the splitter — keep the latest handle for the feeder.
  let flowRef: { pause(): void; resume(): void } | null = null
  // Settlement wakeup for finish()/dispose(): every settle callback fires
  // this AFTER pump() applied its bookkeeping, so a waiter always observes a
  // consistent quiescence snapshot.
  let notify: (() => void) | null = null

  const pump = () => {
    while (!failed && backlog.length > 0 && inflight < RG_FEED_WINDOW && currentId !== null) {
      const next = backlog.shift()!
      feed(next.chunk, next.last)
    }
    if (paused && (backlog.length === 0 || failed)) {
      paused = false
      try { flowRef?.resume() } catch { /* closing */ }
    }
  }

  const feed = (chunk: Buffer | null, last: boolean) => {
    if (failed || currentId === null) return
    if (inflight >= RG_FEED_WINDOW) {
      if (backlog.length >= RG_FEED_BACKLOG_LIMIT) {
        failed = new Error("rg stream feed backlog overflow")
        return
      }
      backlog.push({ chunk, last })
      if (!paused) {
        paused = true
        try { flowRef?.pause() } catch { /* closing */ }
      }
      return
    }
    const id = currentId
    const s = activeIds.get(id)
    if (!s) return
    const open = !s.opened
    s.opened = true
    if (last) s.done = true
    inflight++
    const settled = seams.extract(id, chunk, last, open)
    tracking.push(settled)
    settled.finally(() => {
      inflight--
      pump()
      notify?.()
    }).catch(() => { /* settlement bookkeeping only */ })
    if (last) {
      // The session STAYS tracked until the final feed SETTLES (review
      // round 5 rework): a dispose landing in that window must still see —
      // and invalidate — the id (0-cancels bug). A later oversized line
      // opens a FRESH session (see onOversizedChunk's done check).
      // The row pipe is handled AT CREATION (review round 5): if the worker
      // dies mid-flight, this derived promise would otherwise sit rejected
      // and unobserved until finish() snaps the tracking list — an
      // unhandledRejection. The rejection itself stays loud: `settled` is in
      // tracking and finish() awaits it.
      const rowPipe = settled.then(row => { if (row) matches.push(row) })
      rowPipe.catch(() => { /* surfaced once via `settled` in tracking */ })
      tracking.push(rowPipe)
      settled.then(
        () => { activeIds.delete(id); if (currentId === id) currentId = null; notify?.() },
        () => { activeIds.delete(id); if (currentId === id) currentId = null; notify?.() },
      )
    } else {
      settled.catch(() => { /* the last feed of this stream surfaces the failure */ })
    }
  }

  const splitter = createByteLineSplitter(
    line => {
      const row = seams.parseInline(line)
      if (row) matches.push(row)
    },
    {
      inlineMaxBytes: 65536,
      onOversizedChunk: (chunk, last) => {
        // A session whose final feed is dispatched (done) but not yet
        // settled is CLOSED for new lines — a later oversized line opens a
        // fresh stream instead of feeding a finished tokenizer.
        if (currentId === null || activeIds.get(currentId)!.done) {
          currentId = seams.openStream()
          activeIds.set(currentId, { opened: false, done: false })
        }
        feed(chunk.length > 0 ? chunk : null, last)
      },
    },
  )

  // Wait until EVERY queued feed (in-flight + backlog + the not-yet-sent
  // final feed) has been dispatched and settled. A backlog-queued final feed
  // dispatches asynchronously — its row promise joins `tracking` only at
  // dispatch time, so `finish()` must NOT snap the list before quiescence
  // (that was a real silent-0-rows race under load).
  const quiesce = async () => {
    // A failed stream stops pumping: remaining backlog is dropped under the
    // already-recorded loud failure (waiting for it would hang forever).
    while (!failed && (inflight > 0 || backlog.length > 0 || activeIds.size > 0)) {
      await new Promise<void>(resolve => { notify = resolve })
    }
    await Promise.all(tracking)
  }

  return {
    push(chunk, flow) {
      // A stream that was ended (or failed) is DEAD to late stdout — the
      // timeout-kill backstop can deliver trailing bytes after dispose, and
      // they must never reopen a session (review round 5 rework).
      if (failed || ended) return
      if (flow) flowRef = flow
      try {
        splitter.push(chunk)
      } finally {
        pump()
      }
    },
    endStream() {
      // Exactly once (runRg close is single-shot, but dispose/error paths
      // must never flush a second time — a second flush would fire a second
      // final feed).
      if (ended) return
      ended = true
      splitter.flush()
      pump()
    },
    async finish() {
      if (!ended) throw new Error("rg stream not ended: producer must flush before finish (no partial success)")
      if (failed) throw failed
      await quiesce()
      if (failed) throw failed
      return matches
    },
    async dispose() {
      ended = true
      // Cancel + LOCAL immediate settle (review round 5 rework): an
      // unterminated stream can never produce its finals, so dispose must
      // not gate settlement on them. Invalidate EVERY pending id (review
      // round 5: two oversized lines can have two finals in flight at
      // once — cancelling only the current one let the older id post
      // late), drop the undispatched backlog, fire the worker-context
      // cleanups in the background (their own deadline bounds a wedged
      // worker; every promise here carries a creation-time rejection
      // handler, so nothing surfaces as unhandled and nothing waits), and
      // return at once. In-flight feeds settle on their own — dispose
      // never awaits them.
      const stale = [...activeIds.keys()]
      activeIds.clear()
      currentId = null
      backlog.length = 0
      for (const id of stale) {
        if (!seams.cancel) continue
        try {
          const done = seams.cancel(id)
          if (done && typeof done.catch === "function") done.catch(() => { /* background cleanup */ })
        } catch { /* a cancel failure must never break dispose */ }
      }
    },
  }
}
