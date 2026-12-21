import { describe, expect, it } from "vitest"
import { performance } from "node:perf_hooks"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { SearchSession } from "../../../src/forge/tools/search-session.js"
import { SearchSessionOld } from "./search-session-old.js"
import { resolveRgBinary } from "../../../src/forge/tools/search-core.js"
import { JsGrepEngine } from "../../../src/forge/tools/search-worker.js"

function makeFile(match: boolean) {
  const lines = []
  for (let i = 0; i < 16; i++) lines.push((i === 8 && match ? `needle line ${i}` : `plain line ${i}`).padEnd(63, "x") + "\n")
  return Buffer.from(lines.join(""))
}

function stats(values: number[]) {
  const s = [...values].sort((a, b) => a - b)
  const median = s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2
  const p95 = s[Math.max(0, Math.ceil(0.95 * s.length) - 1)]!
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  return { mean, median, p95, min: s[0]!, max: s[s.length - 1]! }
}

describe("SearchSession implementation A/B for 16 files x 1 KiB", () => {
  it("compares old per-file receipts with batch receipt including mapping work", async () => {
    const resolved = resolveRgBinary()
    if (!resolved.ok) throw new Error("rg unavailable")
    const input = { pattern: "needle", literal: true }
    const files = Array.from({ length: 16 }, (_, i) => makeFile(i % 2 === 1))
    const batches = Number(process.env.BATCHES ?? 80)
    const rounds = Number(process.env.ROUNDS ?? 10)

    async function run(mode: "old" | "new") {
      const js = new JsGrepEngine()
      const session = mode === "old" ? new SearchSessionOld(resolved.binary, input, js) : new SearchSession(resolved.binary, input, js)
      let rows = 0, completed = 0
      const batchTimes: number[] = []
      try {
        for (let b = 0; b < batches; b++) {
          const start = performance.now()
          await session.scan(files, (_index, row) => {
            rows++
            if (row.line !== 9 && row.offset !== 512) throw new Error("bad mapped row")
          }, () => completed++)
          batchTimes.push(performance.now() - start)
        }
        await session.finish()
      } finally {
        await session.stop()
        await js.terminate()
      }
      return { batchTimes, rows, completed }
    }

    const warmOld = await run("old")
    const warmNew = await run("new")
    if (warmOld.rows !== warmNew.rows || warmOld.completed !== warmNew.completed) throw new Error("warm parity mismatch")
    const results: Record<string, any[]> = { old: [], new: [] }
    for (let r = 0; r < rounds; r++) {
      for (const mode of (r % 2 === 0 ? ["old", "new"] : ["new", "old"]) as const) {
        const result = await run(mode)
        const sum = result.batchTimes.reduce((a, b) => a + b, 0)
        results[mode]!.push({
          round: r, meanBatchMs: sum / batches, sumBatchMs: sum,
          rows: result.rows, completed: result.completed,
        })
      }
    }
    expect(results.new!.every(r => r.rows === results.old![0]!.rows && r.completed === 16 * batches)).toBe(true)
    expect(results.old!.every(r => r.rows === results.new![0]!.rows && r.completed === 16 * batches)).toBe(true)
    const oldMeans = results.old!.map(r => r.meanBatchMs)
    const newMeans = results.new!.map(r => r.meanBatchMs)
    const summary = {
      at: new Date().toISOString(),
      rg: resolved.binary,
      batchesPerRound: batches,
      rounds,
      fileCount: 16,
      fileBytes: files.map(f => f.length),
      oldMsPerBatch: stats(oldMeans),
      newMsPerBatch: stats(newMeans),
      speedupMean: stats(oldMeans).mean / stats(newMeans).mean,
      savingsPercent: (1 - stats(newMeans).mean / stats(oldMeans).mean) * 100,
      raw: results,
    }
    writeFileSync(join("archive/2026-12-22-search/framing", "bench-session.json"), JSON.stringify(summary, null, 2))
    console.log(JSON.stringify({
      oldMsPerBatch: summary.oldMsPerBatch,
      newMsPerBatch: summary.newMsPerBatch,
      speedupMean: summary.speedupMean,
      savingsPercent: summary.savingsPercent,
    }, null, 2))
  }, 120000)
})
