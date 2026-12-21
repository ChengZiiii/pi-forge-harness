import { describe, expect, it } from "vitest"
import { performance } from "node:perf_hooks"
import { SearchSession } from "../src/forge/tools/search-session.js"
import { resolveRgBinary } from "../src/forge/tools/search-core.js"
import { JsGrepEngine } from "../src/forge/tools/search-worker.js"
import type { SearchInput, SearchMatch } from "../src/forge/tools/search-types.js"

const resolved = resolveRgBinary()
const rg = resolved.ok ? resolved.binary : undefined

async function withSession(input: SearchInput, run: (session: SearchSession, js: JsGrepEngine) => Promise<void>) {
  const js = new JsGrepEngine()
  const session = new SearchSession(rg!, input, js)
  try {
    await run(session, js)
  } finally {
    await session.stop()
    await js.terminate()
  }
}

function captureWrites(session: SearchSession) {
  const writes: Buffer[] = []
  const returns: boolean[] = []
  const stdin = (session as any).child.stdin
  const write = stdin.write.bind(stdin)
  stdin.write = (chunk: any, ...args: any[]) => {
    writes.push(Buffer.from(chunk))
    const result = write(chunk, ...args)
    returns.push(result)
    return result
  }
  return { writes, returns }
}

function countOccurrences(bytes: Buffer, needle: string) {
  let count = 0, at = 0
  while ((at = bytes.indexOf(needle, at)) !== -1) { count++; at += needle.length }
  return count
}

describe.skipIf(!rg)("SearchSession batch framing", () => {
  it("uses one terminal marker per batch and maps empty, unterminated, multibyte and CRLF files strictly", async () => {
    const files = [
      Buffer.alloc(0),
      Buffer.from("a+b"),
      Buffer.from("before\n\n中a+b\nafter"),
      Buffer.from("no match"),
      Buffer.from("x\r\na+b\r\n"),
      Buffer.from("tail a+b"),
    ]
    await withSession({ pattern: "a+b", literal: true }, async (session) => {
      const { writes } = captureWrites(session)
      const rows: { index: number; row: SearchMatch }[] = []
      let completed = 0
      await session.scan(files, (index, row) => rows.push({ index, row }), () => completed++)
      await session.finish()
      const marker = (session as any).marker as string
      expect(countOccurrences(Buffer.concat(writes), marker)).toBe(1)
      expect(completed).toBe(files.length)
      expect(rows).toEqual([
        { index: 1, row: { line: 1, offset: 0, text: "a+b", submatches: [{ text: "a+b", start: 0, end: 3 }] } },
        { index: 2, row: { line: 3, offset: 8, text: "中a+b\n", submatches: [{ text: "a+b", start: 3, end: 6 }] } },
        { index: 4, row: { line: 2, offset: 3, text: "a+b\r\n", submatches: [{ text: "a+b", start: 0, end: 3 }] } },
        { index: 5, row: { line: 1, offset: 0, text: "tail a+b", submatches: [{ text: "a+b", start: 5, end: 8 }] } },
      ])
    })
  })

  it("maps all 16 files in a batch by both byte boundary and line range", async () => {
    const files = Array.from({ length: 16 }, (_, i) => {
      const lines: string[] = []
      for (let n = 0; n < 16; n++) {
        const head = n === i ? `needle file ${i} line ${n + 1}` : `plain ${i}-${n}`
        lines.push(head.padEnd(63, "x") + "\n")
      }
      let bytes = Buffer.from(lines.join(""))
      if (i > 0 && i % 3 === 0) bytes = Buffer.concat([bytes.subarray(0, 1023), Buffer.from("Z")])
      return bytes
    })
    await withSession({ pattern: "needle", literal: true }, async (session) => {
      const rows: { index: number; row: SearchMatch }[] = []
      let completed = 0
      await session.scan(files, (index, row) => rows.push({ index, row }), () => completed++)
      await session.finish()
      expect(completed).toBe(16)
      expect(rows).toHaveLength(16)
      for (let i = 0; i < 16; i++) {
        const line = i + 1
        let text = `needle file ${i} line ${line}`.padEnd(63, "x") + "\n"
        if (i === 15) text = text.slice(0, -1) + "Z"
        expect(rows[i]).toEqual({
          index: i,
          row: { line, offset: (line - 1) * 64, text, submatches: [{ text: "needle", start: 0, end: 6 }] },
        })
      }
    })
  })

  it("keeps mapping and offsets correct around a giant line streamed through the worker", async () => {
    const files = [
      Buffer.from("first\nneedle\n"),
      Buffer.from("甲".repeat(120000) + "needle\nnext"),
      Buffer.from("last needle"),
    ]
    await withSession({ pattern: "needle", literal: true }, async (session) => {
      const rows: { index: number; row: SearchMatch }[] = []
      let completed = 0
      await session.scan(files, (index, row) => rows.push({ index, row }), () => completed++)
      await session.finish()
      expect(completed).toBe(3)
      expect(rows).toEqual([
        { index: 0, row: { line: 2, offset: 6, text: "needle\n", submatches: [{ text: "needle", start: 0, end: 6 }] } },
        { index: 1, row: { line: 1, offset: 0, text: "甲".repeat(2000) + "...", submatches: [{ text: "needle", start: 360000, end: 360006 }] } },
        { index: 2, row: { line: 1, offset: 0, text: "last needle", submatches: [{ text: "needle", start: 5, end: 11 }] } },
      ])
    })
  })

  it("completes only the files strictly before a throwing limit, matching per-file receipts", async () => {
    const files = ["needle\n", "needle\nneedle\n", "needle\n", "needle\n"].map(line => Buffer.from(line))
    for (const [throwOn, expectedCompleted] of [[1, 0], [2, 1], [3, 1], [5, 3]] as const) {
      await withSession({ pattern: "needle", literal: true }, async (session) => {
        let completed = 0, seen = 0
        const error = await session.scan(files, () => {
          seen++
          if (seen === throwOn) throw new Error("limit reached")
        }, () => completed++).then(() => null, (e: unknown) => e)
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe("limit reached")
        expect(completed).toBe(expectedCompleted)
      })
    }
  }, 15000)

  it("consumes a >4 MiB batch under stdin backpressure with exact per-file positions", async () => {
    const lineLength = 1000, lineCount = 262, hitLine = 201
    const files = Array.from({ length: 16 }, (_, i) => {
      const lines: string[] = []
      for (let n = 1; n <= lineCount; n++) {
        if (n === hitLine) {
          const prefix = `needle-${i}`
          lines.push(prefix + "x".repeat(lineLength - 1 - prefix.length) + "\n")
        } else {
          lines.push("x".repeat(lineLength - 1) + "\n")
        }
      }
      return Buffer.from(lines.join(""))
    })
    await withSession({ pattern: "needle", literal: true }, async (session) => {
      const { returns } = captureWrites(session)
      const rows: { index: number; row: SearchMatch }[] = []
      let completed = 0
      await session.scan(files, (index, row) => rows.push({ index, row }), () => completed++)
      await session.finish()
      expect(returns).toEqual([false])
      expect(completed).toBe(16)
      expect(rows).toHaveLength(16)
      for (let i = 0; i < 16; i++) {
        const prefix = `needle-${i}`
        expect(rows[i]).toEqual({
          index: i,
          row: {
            line: hitLine,
            offset: (hitLine - 1) * lineLength,
            text: prefix + "x".repeat(lineLength - 1 - prefix.length) + "\n",
            submatches: [{ text: "needle", start: 0, end: 6 }],
          },
        })
      }
    })
  }, 15000)

  it("stops mid-batch promptly and rejects the pending scan without a receipt", async () => {
    const files = Array.from({ length: 16 }, () => Buffer.from(("needle " + "x".repeat(100) + "\n").repeat(100)))
    await withSession({ pattern: "needle", literal: true }, async (session) => {
      const outcome = session.scan(files, () => {}, () => {}).then(() => null, (e: unknown) => e)
      const started = performance.now()
      await session.stop()
      const elapsed = performance.now() - started
      const error = await outcome
      expect(error).toBeInstanceOf(Error)
      expect(elapsed).toBeLessThan(2000)
    })
  })

  it("treats an empty file list as no-op framing and rejects marker collisions", async () => {
    await withSession({ pattern: "needle", literal: true }, async (session) => {
      let completed = 0, emitted = 0
      await session.scan([], () => emitted++, () => completed++)
      expect({ completed, emitted }).toEqual({ completed: 0, emitted: 0 })
      await session.scan([Buffer.from("needle")], () => emitted++, () => completed++)
      await session.finish()
      expect({ completed, emitted }).toEqual({ completed: 1, emitted: 1 })
    })
    await withSession({ pattern: "needle", literal: true }, async (session) => {
      const marker = (session as any).marker as string
      await expect(session.scan([Buffer.from(`needle ${marker}\n`)], () => {}, () => {}))
        .rejects.toThrow("Search framing collision")
    })
  })

  it("rejects mismatched match lines and unverified receipts instead of emitting them", async () => {
    for (const fakeRow of [
      { line: 5, offset: 0, text: "a\n", submatches: [] },
      { line: 2, offset: 2, text: "not-a-receipt\n", submatches: [] },
    ]) {
      await withSession({ pattern: "a", literal: true }, async (session) => {
        const stdin = (session as any).child.stdin
        stdin.write = () => true
        ;(session as any).events = (async function* () { yield fakeRow })()
        await expect(session.scan([Buffer.from("a\n")], () => {}, () => {})).rejects.toThrow("Invalid ripgrep offset")
      })
    }
  })
})
