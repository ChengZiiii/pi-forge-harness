import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
      expect(found.content).toContain("  Context 2: next")
    }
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

  it("does not claim definite absence for partial coverage and keeps text and structured counts aligned", async () => {
    writeFileSync(join(root, "big.txt"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x61))
    writeFileSync(join(root, "hit.txt"), "needle\n")
    for (const engine of ENGINES) {
      const result = await grep(engine, { pattern: "needle" })
      expect(result.metadata).toMatchObject({
        complete: false, status: "partial", truncated: true, reason: "targets skipped",
        matches: 1, binary: 0, skipped: 1,
      })
      expect(result.output).toHaveLength(result.metadata.matches as number)
      expect(result.content).toContain("partial:")
      expect(result.content).toContain("targets skipped")
      expect(result.content).toContain("possibly incomplete")
      expect(result.content).toContain("skipped target: big.txt")
      expect(result.content).not.toContain("No matches found")
    }
    // Zero retained rows under partial coverage: never "No matches found".
    rmSync(join(root, "hit.txt"))
    for (const engine of ENGINES) {
      const result = await grep(engine, { pattern: "needle" })
      expect(result.output).toHaveLength(0)
      expect(result.metadata).toMatchObject({ complete: false, status: "partial", matches: 0, skipped: 1 })
      expect(result.content).toContain("0 results retained")
      expect(result.content).not.toContain("No matches found")
    }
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
