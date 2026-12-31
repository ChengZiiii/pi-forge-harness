import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runForgeSearch } from "../src/forge/tools/index.js"
import { JsGrepEngine } from "../src/forge/tools/search-worker.js"
import type { SearchInput } from "../src/forge/tools/search-types.js"

const allow = async () => {}
const ENGINES = ["auto", "builtin-js"] as const
const BYTE_LIMIT = 256 * 1024
let base: string, root: string, home: string

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "forge-coverage-"))
  root = join(base, "project")
  home = join(base, "home")
  mkdirSync(root)
  mkdirSync(home)
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home)
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
})

const grep = (engine: (typeof ENGINES)[number], input: SearchInput) =>
  runForgeSearch("grep", input, root, "coverage", allow, undefined, { engine })

describe("search coverage parity across engines and worker", () => {
  it("returns the same Unicode, regex, context, line-number and offset results in both engines", async () => {
    writeFileSync(join(root, "u.txt"), "\uFEFF第一行\r\n中a+b\r\n第三行 needle 结尾")
    writeFileSync(join(root, "crlf.txt"), "alpha\r\nbeta\r\n")
    writeFileSync(join(root, "trail.txt"), "before\nneedle\nafter")
    const expectedLiteral = [{
      entry: { path: "u.txt", type: "file" },
      line: 2, offset: 11, text: "中a+b\r\n",
      submatches: [{ text: "a+b", start: 3, end: 6 }],
      context: [{ line: 1, text: "第一行" }, { line: 3, text: "第三行 needle 结尾" }],
    }]
    const expectedRegex = [{
      entry: { path: "u.txt", type: "file" },
      line: 3, offset: 19, text: "第三行 needle 结尾",
      submatches: [{ text: "第三行 needle", start: 0, end: 16 }],
      context: [{ line: 2, text: "中a+b" }],
    }]
    const expectedProperty = [
      {
        entry: { path: "u.txt", type: "file" },
        line: 1, offset: 0, text: "第一行\r\n",
        submatches: [{ text: "第一行", start: 0, end: 9 }],
      },
      {
        entry: { path: "u.txt", type: "file" },
        line: 2, offset: 11, text: "中a+b\r\n",
        submatches: [{ text: "中", start: 0, end: 3 }],
      },
      {
        entry: { path: "u.txt", type: "file" },
        line: 3, offset: 19, text: "第三行 needle 结尾",
        submatches: [{ text: "第三行", start: 0, end: 9 }, { text: "结尾", start: 17, end: 23 }],
      },
    ]
    for (const engine of ENGINES) {
      const literal = await grep(engine, { pattern: "a+b", literal: true, context: 1 })
      expect(literal.output).toEqual(expectedLiteral)
      expect(literal.metadata).toMatchObject({ complete: true, status: "completed", matches: 1, binary: 0, skipped: 0 })
      expect(literal.content).toContain("  Line 2: 中a+b")
      expect(literal.content).toContain("  Context 1: 第一行")
      expect(literal.content).toContain("  Context 3: 第三行 needle 结尾")

      const regex = await grep(engine, { pattern: "第三行\\s+needle", context: 1 })
      expect(regex.output).toEqual(expectedRegex)
      expect(regex.metadata).toMatchObject({ complete: true, status: "completed", matches: 1 })

      const property = await grep(engine, { pattern: "\\p{Script=Han}+" })
      expect(property.output).toEqual(expectedProperty)
      expect(property.metadata).toMatchObject({ complete: true, matches: 3 })

      const crlf = await grep(engine, { pattern: "beta", context: 1 })
      expect(crlf.output).toEqual([{
        entry: { path: "crlf.txt", type: "file" },
        line: 2, offset: 7, text: "beta\r\n",
        submatches: [{ text: "beta", start: 0, end: 4 }],
        context: [{ line: 1, text: "alpha" }],
      }])
      expect(crlf.content).toContain("  Context 1: alpha")
      expect(crlf.content).not.toContain("alpha\r")

      const trailing = await grep(engine, { pattern: "^needle$", context: 1 })
      expect(trailing.output).toEqual([{
        entry: { path: "trail.txt", type: "file" },
        line: 2, offset: 7, text: "needle\n",
        submatches: [{ text: "needle", start: 0, end: 6 }],
        context: [{ line: 1, text: "before" }, { line: 3, text: "after" }],
      }])
    }
  })

  it("keeps giant-line offsets, context and byte-capped previews consistent in both engines", async () => {
    writeFileSync(join(root, "giant.txt"), "甲".repeat(120000) + "needle\nnext")
    for (const engine of ENGINES) {
      const found = await grep(engine, { pattern: "needle", context: 1 })
      expect(found.metadata).toMatchObject({ complete: true, status: "completed", matches: 1 })
      expect(found.output).toMatchObject([{
        line: 1,
        offset: 0,
        submatches: [{ text: "needle", start: 360000, end: 360006 }],
        context: [{ line: 2, text: "next" }],
      }])
      expect(found.content).toContain("needle")
      expect((found.output[0] as any).text).toContain("needle")
      expect(found.content).toContain("  Context 2: next")
    }
  })

  it("does not emit an explicit binary file as a text hit at limit one", async () => {
    writeFileSync(join(root, "only.bin"), Buffer.from("needle" + String.fromCharCode(0) + "tail"))
    const result = await grep("auto", { pattern: "needle", path: "only.bin", limit: 1 })
    expect(result.output).toEqual([])
    expect(result.metadata).toMatchObject({ native: true, complete: true, binary: 1, read: 0 })
  })

  it("reports binary-only no-match as eligible text no-match with the excluded count", async () => {
    writeFileSync(join(root, "only.bin"), Buffer.concat([Buffer.from("needle"), Buffer.from([0]), Buffer.from("tail")]))
    writeFileSync(join(root, "empty.txt"), "")
    for (const engine of ENGINES) {
      const result = await grep(engine, { pattern: "needle" })
      expect(result.output).toEqual([])
      expect(result.metadata).toMatchObject({
        complete: true, status: "completed", truncated: false, matches: 0, binary: 1, skipped: 0,
      })
      const summary = result.content.split("\n").find(line => /no .*matches found/i.test(line))
      expect(summary).toBeDefined()
      expect(summary).toMatch(/eligible text/i)
      expect(summary).toContain("1 binary excluded")
      expect(result.content).toContain("1 binary excluded")
    }
  })

  it("scans over-8 MiB files on the direct native path while the builtin-js cap stays visibly partial", async () => {
    writeFileSync(join(root, "big.txt"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x61))
    writeFileSync(join(root, "hit.txt"), "needle\n")
    const auto = await grep("auto", { pattern: "needle" })
    expect(auto.metadata).toMatchObject({
      native: true, read: 0, complete: true, status: "completed", truncated: false,
      reason: undefined, matches: 1, binary: 0, skipped: 0,
      skippedReasons: {},
    })
    expect(auto.output).toHaveLength(1)
    expect(auto.content).not.toContain("partial:")
    expect(auto.content).not.toContain("file size limit")
    const fallback = await grep("builtin-js", { pattern: "needle" })
    expect(fallback.metadata).toMatchObject({
      complete: false, status: "partial", truncated: true, reason: "targets skipped",
      matches: 1, binary: 0, skipped: 1,
      skippedReasons: { "file size limit": 1 },
    })
    expect(fallback.metadata.skippedSamples).toEqual([{ path: "big.txt", reason: "file size limit" }])
    expect(fallback.output).toHaveLength(1)
    expect(fallback.content).toContain("partial:")
    expect(fallback.content).toContain("targets skipped")
    expect(fallback.content).toContain("file size limit")
    expect(fallback.content).toContain("possibly incomplete")
    expect(fallback.content).toContain("skipped target: big.txt")
    expect(fallback.content).not.toContain("No matches found")
    // Zero retained rows under partial coverage: never "No matches found".
    rmSync(join(root, "hit.txt"))
    const autoEmpty = await grep("auto", { pattern: "needle" })
    expect(autoEmpty.output).toHaveLength(0)
    expect(autoEmpty.metadata).toMatchObject({ complete: true, status: "completed", matches: 0, skipped: 0 })
    expect(autoEmpty.content).toContain("No matches found")
    const fallbackEmpty = await grep("builtin-js", { pattern: "needle" })
    expect(fallbackEmpty.output).toHaveLength(0)
    expect(fallbackEmpty.metadata).toMatchObject({ complete: false, status: "partial", matches: 0, skipped: 1, skippedReasons: { "file size limit": 1 } })
    expect(fallbackEmpty.content).toContain("0 results retained")
    expect(fallbackEmpty.content).not.toContain("No matches found")
  })

  it("finds the rare target beyond the controlled 8 MiB cap on the direct native path", async () => {
    const head = "a".repeat(8 * 1024 * 1024)
    writeFileSync(join(root, "large.json"), `${head}\n{"marker":"rareTargetEnd"}\n`)
    const result = await grep("auto", { pattern: "rareTargetEnd", context: 1 })
    expect(result.metadata).toMatchObject({
      native: true, read: 0, complete: true, status: "completed", truncated: false,
      matches: 1, skipped: 0,
    })
    expect(result.output).toMatchObject([{ line: 2, text: "{\"marker\":\"rareTargetEnd\"}\n" }])
    expect((result.output[0] as any).context).toMatchObject([{ line: 1 }])
    expect(result.content).not.toContain("partial:")
    const controlled = await grep("builtin-js", { pattern: "rareTargetEnd", context: 1 })
    expect(controlled.metadata).toMatchObject({
      complete: false, status: "partial", truncated: true,
      reason: "targets skipped", matches: 0, skipped: 1,
      skippedReasons: { "file size limit": 1 },
    })
    expect(controlled.metadata.skippedSamples).toEqual([{ path: "large.json", reason: "file size limit" }])
    expect(controlled.content).toContain("skipped target: large.json")
    expect(controlled.content).not.toContain("No matches found")
  })

  it("enforces result and byte limits in both engines with matching structured state", async () => {
    writeFileSync(join(root, "many.txt"), "x\n".repeat(120))
    for (const engine of ENGINES) {
      const limited = await grep(engine, { pattern: "x", limit: 5 })
      expect(limited.output).toHaveLength(5)
      expect(limited.metadata).toMatchObject({
        complete: false, status: "partial", truncated: true, reason: "result limit reached",
        matches: 5, limit: 5, binary: 0, skipped: 0,
      })
      expect(limited.output).toHaveLength(limited.metadata.matches as number)
      expect(limited.content).toContain("partial:")
      expect(limited.content).toContain("result limit reached")
      expect(limited.content).toContain("possibly incomplete")
      expect(limited.content).toContain("Found 5 matches")
      expect(limited.content).not.toContain("No matches found")

      const defaulted = await grep(engine, { pattern: "x" })
      expect(defaulted.metadata).toMatchObject({
        complete: false, status: "partial", reason: "result limit reached", matches: 100, limit: 100,
      })
      expect(defaulted.output).toHaveLength(100)
    }
    rmSync(join(root, "many.txt"))
    writeFileSync(join(root, "dense.txt"), ("中".repeat(1800) + "needle\n").repeat(80))
    for (const engine of ENGINES) {
      const dense = await grep(engine, { pattern: "needle", limit: 5000 })
      expect(dense.metadata).toMatchObject({
        complete: false, status: "partial", truncated: true, reason: "output byte limit reached",
        binary: 0, skipped: 0,
      })
      const matches = dense.metadata.matches as number
      expect(matches).toBeGreaterThan(0)
      expect(matches).toBeLessThan(80)
      expect(dense.output).toHaveLength(matches)
      expect(Buffer.byteLength(dense.content)).toBeLessThanOrEqual(BYTE_LIMIT)
      expect(Buffer.byteLength(JSON.stringify(dense.output))).toBeLessThanOrEqual(BYTE_LIMIT)
      expect(dense.content).toContain("partial:")
      expect(dense.content).toContain("output byte limit reached")
      expect(dense.content).not.toContain("No matches found")
    }
  })

  it("falls back visibly to builtin-js when ripgrep is unavailable", async () => {
    writeFileSync(join(root, "hit.txt"), "needle\n")
    const oldPath = process.env.PATH
    process.env.PATH = ""
    try {
      const result = await grep("auto", { pattern: "needle" })
      expect(result.metadata).toMatchObject({
        engine: "builtin-js", native: false, fallbackReason: "ripgrep unavailable",
        complete: true, status: "completed", matches: 1,
      })
      expect(result.content).toContain("controlled fallback: ripgrep unavailable")
      expect(result.output).toHaveLength(1)
    } finally {
      process.env.PATH = oldPath
    }
  })

  it("reports an empty tree as complete no-result in text and structure", async () => {
    for (const engine of ENGINES) {
      const result = await grep(engine, { pattern: "needle" })
      expect(result.output).toEqual([])
      expect(result.metadata).toMatchObject({ complete: true, status: "completed", matches: 0, binary: 0, skipped: 0 })
      expect(result.content).toContain("scope exhausted")
      expect(result.content).toContain("No matches found")
      expect(result.content).not.toContain("possibly incomplete")
    }
  })

  it("keeps worker-thread rows identical to the in-process mapper and discloses an unavailable worker", async () => {
    const engine = new JsGrepEngine()
    try {
      const bytes = Buffer.from("第一行\r\n中a+b\r\nneedle\n" + "甲".repeat(120000) + "needle\n", "utf8")
      const input = { pattern: "第一行|needle", literal: false, limit: 10 }
      const rows = await engine.run(bytes, input)
      expect(rows).toMatchObject([
        { line: 1, offset: 0, text: "第一行\r\n", submatches: [{ text: "第一行", start: 0, end: 9 }] },
        { line: 3, offset: 19, text: "needle\n", submatches: [{ text: "needle", start: 0, end: 6 }] },
        { line: 4, offset: 26, submatches: [{ text: "needle", start: 360000, end: 360006 }] },
      ])
      const literalRows = await engine.run(Buffer.from("中a+b\n"), { pattern: "a+b", literal: true, limit: 10 })
      expect(literalRows).toMatchObject([{ line: 1, offset: 0, submatches: [{ text: "a+b", start: 3, end: 6 }] }])
      const limited = await engine.run(Buffer.from("x\n".repeat(20)), { pattern: "x", literal: false, limit: 3 })
      expect(limited).toHaveLength(3)
    } finally {
      await engine.terminate()
    }
    const unavailable = new JsGrepEngine(() => null)
    const notices: string[] = []
    const rows = await unavailable.run(Buffer.from("needle\n"), { pattern: "needle", literal: false, limit: 10 }, { onNotice: m => notices.push(m) })
    expect(rows).toEqual([])
    expect(notices[0]).toContain("isolated worker unavailable")
  })
})

// 1.1/1.2: reproducible synthetic fixtures (no user body collection) for
// direct native streaming, controlled fallback, cancel and deny-zero-read.
describe("native direct fixture set", () => {
  it("covers long lines, cross-block matches, seven large JSONs, binary, denial and cancellation", async () => {
    const mkdir = mkdirSync, write = writeFileSync
    const fixtures = join(root, "fixtures")
    mkdir(fixtures)
    const pad = (n: number, ch = "a") => ch.repeat(n)
    const big = 8 * 1024 * 1024
    // Seven >8 MiB JSONs; the rare target is at the tail of the last one.
    for (let i = 1; i <= 7; i++) {
      const tail = i === 7 ? `,"marker":"rareTargetEnd"` : `,"marker":"filler${i}"`
      write(join(fixtures, `large-${i}.json`), `{"pad":"${pad(big + 64)}"${tail}}\n`)
    }
    // 10 MiB single line with the target at its end (cross-block by definition).
    write(join(fixtures, "single-line.json"), `${pad(10 * 1024 * 1024)}rareTargetEnd\n`)
    // Match straddling the 64 KiB streaming chunk boundary.
    const left = pad(64 * 1024 - 3, "x")
    write(join(fixtures, "cross-block.txt"), `${left}NEEDLE_CROSS\ntail\n`)
    // Binary with NUL in the first 8 KiB.
    write(join(fixtures, "binary.bin"), Buffer.concat([Buffer.from("NEEDLE_CROSS\0"), Buffer.from("tail")]))
    // Set digest of paths+sizes only; never collects any file body.
    const digest = createHash("sha256")
      .update(readdirSync(fixtures).sort().map(name => {
        const st = statSync(join(fixtures, name))
        return `${name}:${st.size}`
      }).join("\n")).digest("hex")
    expect(digest).toHaveLength(64)

    const seven = await grep("auto", { pattern: "rareTargetEnd", literal: true })
    expect(seven.metadata).toMatchObject({ native: true, complete: true, status: "completed", matches: 2, skipped: 0 })
    const matches = seven.output as any[]
    expect(matches.map((m: any) => m.entry.path)).toEqual([join("fixtures", "large-7.json"), join("fixtures", "single-line.json")])
    expect(matches[0]!.line).toBe(1)
    expect(matches[1]!.line).toBe(1)
    expect(matches[1]!.submatches[0].start).toBe(10 * 1024 * 1024)
    expect(matches[1]!.text.length).toBeLessThanOrEqual(2003)
    const missing = await grep("auto", { pattern: "absentTargetEnd", literal: true })
    expect(missing.metadata).toMatchObject({ native: true, read: 0, complete: true, matches: 0, skipped: 0, scanned: 0 })

    const cross = await grep("auto", { pattern: "NEEDLE_CROSS", literal: true })
    expect(cross.metadata).toMatchObject({ native: true, complete: true, matches: 1, binary: 1, skipped: 0 })
    expect((cross.output as any[]).map(m => m.entry.path)).toEqual([join("fixtures", "cross-block.txt")])

    // Controlled fallback (builtin-js / ripgrep-unavailable) must disclose the
    // 8 MiB cap instead of claiming complete coverage.
    const controlled = await grep("builtin-js", { pattern: "rareTargetEnd", literal: true })
    expect(controlled.metadata).toMatchObject({ native: false, complete: false, status: "partial", skipped: 8 })
    expect(controlled.content).toContain("file size limit")
    expect(controlled.content).toContain("partial:")

    // Denied external target: zero body reads of the denied file.
    const outside = join(base, "denied-outside")
    mkdir(outside)
    write(join(outside, "secret.txt"), "NEEDLE_CROSS")
    symlinkSync(outside, join(root, "external"), "junction")
    await expect(runForgeSearch("grep", { pattern: "NEEDLE_CROSS", literal: true }, root, "deny",
      async (raw: any) => { if (raw.action === "external_directory") throw new Error("DENIED") },
      undefined, { engine: "auto" })).rejects.toMatchObject({ result: { metadata: { read: 0, status: "failed" } } })

    // Cancellation mid-search: process is killed and no success is claimed.
    const controller = new AbortController()
    const pending = runForgeSearch("grep", { pattern: "NEEDLE_CROSS", literal: true }, root, "cancel", allow,
      controller.signal, { engine: "auto" })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ kind: "aborted" })
  }, 60000)
})
