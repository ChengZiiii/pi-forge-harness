// Probe: measure rg stdin framing overhead for 16 files x 1 KiB per batch.
// Compares the current per-file marker protocol with one terminal marker per
// batch. Uses the exact rg argv from SearchSession, sends batches sequentially
// (write batch, drain events to the terminal receipt, next batch) as
// SearchSession.scan does, and validates every event offset/line before timing
// is accepted.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { performance } from "node:perf_hooks"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const outDir = "C:/Users/Soren/Desktop/AgentWorkCommon/opencode_plugin_dev/pi-forge-release/archive/2026-12-22-search/framing"
const rg = process.argv[2] ?? "rg"

function makeFile(match) {
  const lines = []
  for (let i = 0; i < 16; i++) {
    const head = i === 8 && match ? `needle line ${i}` : `plain line ${i}`
    lines.push(head.padEnd(63, "x") + "\n")
  }
  const buf = Buffer.from(lines.join(""), "utf8")
  if (buf.length !== 1024) throw new Error(`fixture size ${buf.length}`)
  return buf
}

function lineCount(bytes) {
  let lines = 0
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) lines += 1
  if (bytes.length > 0 && bytes.at(-1) !== 10) lines += 1
  return lines
}

function frameBatch(files, marker, baseOffset, baseLine) {
  const parts = []
  let offset = baseOffset
  const fileRanges = []
  for (const bytes of files) {
    const append = bytes.length > 0 && bytes.at(-1) !== 10
    fileRanges.push({ startOffset: offset, endOffset: offset + bytes.length + (append ? 1 : 0), lines: lineCount(bytes) })
    parts.push(bytes)
    if (append) parts.push(Buffer.from("\n"))
    offset += bytes.length + (append ? 1 : 0)
  }
  const markerOffset = offset
  const markerLine = baseLine + fileRanges.reduce((a, f) => a + f.lines, 0) + 1
  parts.push(Buffer.from(marker + "\n"))
  offset += marker.length + 1
  return { buf: Buffer.concat(parts), fileRanges, markerOffset, markerLine, totalBytes: offset - baseOffset }
}

function frameOld(files, marker, baseOffset, baseLine) {
  const parts = []
  let offset = baseOffset
  let line = baseLine
  const receipts = []
  const fileRanges = []
  for (const bytes of files) {
    const append = bytes.length > 0 && bytes.at(-1) !== 10
    fileRanges.push({ startOffset: offset, endOffset: offset + bytes.length + (append ? 1 : 0), startLine: line + 1, lines: lineCount(bytes) })
    parts.push(bytes)
    if (append) parts.push(Buffer.from("\n"))
    offset += bytes.length + (append ? 1 : 0)
    line += lineCount(bytes)
    receipts.push({ offset, line: line + 1 })
    parts.push(Buffer.from(marker + "\n"))
    offset += marker.length + 1
    line += 1
  }
  return { buf: Buffer.concat(parts), fileRanges, receipts, totalBytes: offset - baseOffset }
}

function runRound(mode, files, batches) {
  return new Promise((resolve, reject) => {
    const marker = `forge${randomUUID().replaceAll("-", "")}`
    const child = spawn(rg, ["--no-config", "--text", "--encoding", "none", "--json", "--line-buffered",
      "-e", "needle", "-e", marker, "--", "-"], { windowsHide: true })
    let done = false
    let sent = 0
    let receivedMarkers = 0
    let current = null
    let baseOffset = 0
    let baseLine = 0
    const durations = []
    let matches = 0
    let markers = 0
    let stderr = ""
    let left = ""
    const roundStart = performance.now()
    const finish = (error) => {
      if (done) return
      done = true
      child.stdin.end()
      child.kill("SIGKILL")
      if (error) reject(error)
      else resolve({ durations, totalMs: performance.now() - roundStart, matches, markers, batches })
    }
    const sendBatch = () => {
      if (done) return
      if (sent >= batches) {
        child.stdin.end()
        return
      }
      const expected = mode === "old" ? files.length : 1
      const frame = mode === "old"
        ? frameOld(files, marker, baseOffset, baseLine)
        : frameBatch(files, marker, baseOffset, baseLine)
      current = { frame, expected, seen: 0, seconds: performance.now() }
      child.stdin.write(frame.buf)
      // Compute cumulative base offset/line for the next batch.
      baseOffset += frame.totalBytes
      baseLine += frame.fileRanges.reduce((a, f) => a + f.lines, 0) + (mode === "old" ? files.length : 1)
      receivedMarkers = 0
      sent++
    }
    const checkMarker = (d) => {
      markers++
      if (!current) { finish(new Error("marker without in-flight batch")); return }
      if (mode === "old") {
        const receipt = current.frame.receipts[current.seen]
        if (d.absolute_offset !== receipt.offset || d.line_number !== receipt.line) {
          finish(new Error(`bad old marker ${current.seen}: offset=${d.absolute_offset}/${receipt.offset} line=${d.line_number}/${receipt.line}`))
          return
        }
      } else {
        if (d.absolute_offset !== current.frame.markerOffset || d.line_number !== current.frame.markerLine) {
          finish(new Error(`bad batch marker offset=${d.absolute_offset}/${current.frame.markerOffset} line=${d.line_number}/${current.frame.markerLine}`))
          return
        }
      }
      current.seen++
      receivedMarkers++
      if (current.seen === current.expected) {
        durations.push(performance.now() - current.seconds)
        current = null
        if (sent >= batches) finish()
        else sendBatch()
      }
    }
    const onEvent = (line) => {
      let ev
      try { ev = JSON.parse(line) } catch (e) { finish(new Error(`bad json: ${e.message}`)); return }
      if (ev.type !== "match") return
      const d = ev.data
      const text = d.lines.text ?? Buffer.from(d.lines.bytes ?? "", "base64").toString("utf8")
      if (text === marker + "\n") { checkMarker(d); return }
      matches++
    }
    child.stdout.on("data", chunk => {
      left += chunk.toString("utf8")
      let idx
      while ((idx = left.indexOf("\n")) !== -1) {
        const line = left.slice(0, idx)
        left = left.slice(idx + 1)
        if (line) onEvent(line)
        if (done) return
      }
    })
    child.stderr.on("data", d => { stderr += d.toString() })
    child.on("error", finish)
    child.on("close", code => {
      if (!done) {
        if (left.trim()) onEvent(left.trim())
        if (!done) finish(sent >= batches && current === null ? undefined : new Error(`closed early code=${code} sent=${sent} current=${!!current} ${stderr}`))
      }
    })
    sendBatch()
  })
}

const allFiles = Array.from({ length: 16 }, (_, i) => makeFile(i % 2 === 0 ? false : true))
// Sanity: one file without final LF as well.
allFiles[15] = Buffer.concat([allFiles[15].subarray(0, 1023), Buffer.from("Z")])
if (allFiles[15].length !== 1024 || allFiles[15].at(-1) === 10) throw new Error("unterminated fixture")

const batches = Number(process.env.BATCHES ?? 80)
const rounds = Number(process.env.ROUNDS ?? 8)
// Warmup
await runRound("old", allFiles, 4)
await runRound("batch", allFiles, 4)
const results = { old: [], batch: [] }
for (let r = 0; r < rounds; r++) {
  for (const mode of (r % 2 === 0 ? ["old", "batch"] : ["batch", "old"])) {
    const res = await runRound(mode, allFiles, batches)
    const total = res.durations.reduce((a, b) => a + b, 0)
    results[mode].push({ round: r, totalMs: res.totalMs, sumBatchMs: total, meanBatchMs: total / batches, matches: res.matches, markers: res.markers })
    process.stdout.write(`${mode} r${r}: ${(total / batches).toFixed(4)} ms/batch (matches=${res.matches}, markers=${res.markers})\n`)
  }
}
function stats(values) {
  const s = [...values].sort((a, b) => a - b)
  const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
  const p95 = s[Math.max(0, Math.ceil(0.95 * s.length) - 1)]
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  return { mean, median, p95, min: s[0], max: s[s.length - 1] }
}
const oldMeans = results.old.map(r => r.meanBatchMs)
const batchMeans = results.batch.map(r => r.meanBatchMs)
const summary = {
  at: new Date().toISOString(), rg, batchesPerRound: batches, rounds,
  fileCount: allFiles.length, fileBytes: allFiles.map(f => f.length),
  oldMsPerBatch: stats(oldMeans), batchMsPerBatch: stats(batchMeans),
  oldTotalMsPerRound: stats(results.old.map(r => r.totalMs)),
  batchTotalMsPerRound: stats(results.batch.map(r => r.totalMs)),
  speedupMean: stats(oldMeans).mean / stats(batchMeans).mean,
  savingsPercent: (1 - stats(batchMeans).mean / stats(oldMeans).mean) * 100,
  raw: results,
}
writeFileSync(join(outDir, "probe-framing.json"), JSON.stringify(summary, null, 2))
console.log(JSON.stringify({ oldMsPerBatch: summary.oldMsPerBatch, batchMsPerBatch: summary.batchMsPerBatch, savingsPercent: summary.savingsPercent, speedupMean: summary.speedupMean }, null, 2))
