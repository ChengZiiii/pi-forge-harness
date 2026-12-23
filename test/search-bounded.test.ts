import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { linkSync, unlinkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runForgeSearch } from "../src/forge/tools/index.js"
import { acquireEngineSlot, releaseEngineSlot, ENGINE_GLOBAL_LIMIT } from "../src/forge/tools/search-pool.js"
import type { SearchInput } from "../src/forge/tools/search-authorized.js"
import { NativeSearchProcess } from "../src/forge/tools/search-native.js"

let base: string, root: string, home: string
const allow = async () => {}
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "forge-bounded-"))
  root = join(base, "project"); home = join(base, "home")
  mkdirSync(root); mkdirSync(home)
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home)
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
})

it("auto grep passes the root directly to rg without a candidate pre-scan", async () => {
  writeFileSync(join(root, "a.txt"), "authorized needle")
  const launch = vi.spyOn(NativeSearchProcess.prototype, "launch")
  try {
    const result = await runForgeSearch("grep", { pattern: "needle" }, root, "grep", allow, undefined, { engine: "auto" })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch.mock.calls[0]![1]).not.toContain("--files")
    expect(launch.mock.calls[0]![1]).toContain("--json")
    expect(launch.mock.calls[0]![1].slice(-2)).toEqual(["--", root])
    expect(result.metadata).toMatchObject({
      engine: "ripgrep", native: true, complete: true, read: 0, scanned: 1,
    })
    expect(result.metadata.fallbackReason).toBeUndefined()
    expect(result.output).toMatchObject([{ line: 1, text: "authorized needle" }])
  } finally { launch.mockRestore() }
})

it("auto find remains eligible for native file enumeration on a mutable root", async () => {
  writeFileSync(join(root, "a.txt"), "needle")
  const launch = vi.spyOn(NativeSearchProcess.prototype, "launch")
  try {
    const result = await runForgeSearch("glob", { pattern: "*.txt" }, root, "find", allow, undefined, { engine: "auto" })
    expect(launch).toHaveBeenCalledTimes(1)
    expect(launch.mock.calls[0]![1]).toContain("--files")
    expect(result.metadata).toMatchObject({ native: true, complete: true, read: 0, count: 1 })
    expect(result.output).toHaveLength(1)
  } finally { launch.mockRestore() }
})

for (const engine of ["auto", "builtin-js"] as const) describe(engine, () => {
  const grep = (query: SearchInput) => runForgeSearch("grep", query, root, "test", allow, undefined, { engine })
  it("keeps line, UTF-8 offset, final LF and context local to each file", async () => {
    writeFileSync(join(root, "a.txt"), "before\n\n中a+b\nafter")
    writeFileSync(join(root, "b.txt"), "a+b")
    writeFileSync(join(root, "binary"), "\0a+b")
    const found = await grep({ pattern: "a+b", literal: true, context: 1 })
    expect(found.output).toMatchObject([
      { line: 3, offset: 8, text: "中a+b\n", submatches: [{ start: 3, end: 6 }], context: [{ line: 2, text: "" }, { line: 4, text: "after" }] },
      { line: 1, offset: 0, text: "a+b", context: [] },
    ])
    expect(found.metadata).toMatchObject({ complete: true, binary: 1 })
    expect((await grep({ pattern: "^$" })).output).toMatchObject([{ line: 2, text: "\n" }])
    expect((await grep({ pattern: "^a\\+b$" })).output).toMatchObject([{ line: 1, text: "a+b" }])
    expect((await grep({ pattern: "aftera" })).content).toContain("No matches found")
  })
  it("does not silently accept invalid expressions or leak a frame on an empty tree", async () => {
    await expect(grep({ pattern: "(" })).rejects.toMatchObject({ result: { metadata: { status: "failed", complete: false } } })
    expect((await grep({ pattern: ".*" })).output).toEqual([])
  })
  it("rejects stream-dependent anchors but preserves escaped and literal text", async () => {
    writeFileSync(join(root, "a"), "abc\n\\A")
    writeFileSync(join(root, "b"), "abc\n\\z")
    for (const pattern of ["\\Aabc", "abc\\z", "\\Aabc\\z"]) {
      await expect(grep({ pattern })).rejects.toThrow(/Unsupported absolute regex anchor/)
    }
    expect((await grep({ pattern: "^abc$" })).output).toHaveLength(2)
    expect((await grep({ pattern: "\\\\A" })).output).toHaveLength(1)
    expect((await grep({ pattern: "\\z", literal: true })).output).toHaveLength(1)
  })
  it("normalizes BOM per file and counts hard links by device and inode", async () => {
    const original = join(root, "original")
    writeFileSync(original, "﻿needle")
    linkSync(original, join(root, "other"))
    writeFileSync(join(root, "third"), "﻿needle")
    const result = await grep({ pattern: "^needle$" })
    expect(result.output).toMatchObject([{ line: 1, offset: 0, text: "needle" }, { line: 1, offset: 0, text: "needle" }])
    expect(result.metadata).toMatchObject({ duplicates: 1, read: engine === "auto" ? 0 : 2, native: engine === "auto", complete: true })
    const files = await runForgeSearch("glob", { pattern: "*" }, root, "links", allow)
    expect(files.output).toHaveLength(2)
    expect(files.metadata.duplicates).toBe(1)
  })
  it("retains an oversized submatch with exact byte ranges", async () => {
    writeFileSync(join(root, "huge"), "a".repeat(300000))
    const found = await grep({ pattern: "a+" })
    expect(found.output).toMatchObject([{ line: 1, offset: 0, submatches: [{ start: 0, end: 300000, text: "a".repeat(2000) }] }])
  })
  it("handles giant lines and bounds both result bodies", async () => {
    writeFileSync(join(root, "giant"), "甲".repeat(120000) + "needle\nnext")
    const result = await grep({ pattern: "needle", context: 1 })
    expect(result.output).toMatchObject([{ line: 1, submatches: [{ start: 360000, end: 360006 }], context: [{ line: 2, text: "next" }] }])
    writeFileSync(join(root, "dense"), ("中".repeat(1800) + "needle\n").repeat(200))
    const dense = await grep({ pattern: "needle", limit: 99999 })
    expect(dense.metadata).toMatchObject({ limit: 5000, reason: "output byte limit reached", complete: false })
    expect(Buffer.byteLength(dense.content)).toBeLessThanOrEqual(256 * 1024)
    expect(Buffer.byteLength(JSON.stringify(dense.output))).toBeLessThanOrEqual(256 * 1024)
  })
  if (engine === "auto") it("completes native no-match traversal for more than 512 files", async () => {
    for (let i = 0; i < 700; i++) writeFileSync(join(root, `no-hit-${i}.txt`), "ordinary content\n")
    const result = await grep({ pattern: "needle-that-is-not-present", literal: true, limit: 5 })
    expect(result.output).toEqual([])
    expect(result.metadata).toMatchObject({ native: true, complete: true, matches: 0, read: 0, scanned: 700 })
    expect(result.metadata.fallbackReason).toBeUndefined()
  }, 30000)

  it("stops on N, N+1, default 100 and dense filenames before enumerating the tree", async () => {
    writeFileSync(join(root, "lines"), "x\nx\nx\nx\nx")
    expect((await grep({ pattern: "x", limit: 5 })).metadata).toMatchObject({ matches: 5, complete: false })
    writeFileSync(join(root, "lines"), "x\n".repeat(101))
    expect((await grep({ pattern: "x" })).metadata).toMatchObject({ matches: 100, complete: false })
    for (let i = 0; i < 120; i++) writeFileSync(join(root, i + ".txt"), "needle")
    const dense = await grep({ pattern: "needle", limit: 5 })
    expect(dense.output).toHaveLength(5)
    expect(dense.metadata.read).toBeLessThanOrEqual(16)
    if (engine === "auto") expect(dense.metadata.nativeSearchStarts).toBeGreaterThanOrEqual(5)
    const names = await runForgeSearch("glob", { pattern: "*.txt", limit: 5 }, root, "find", allow, undefined, { engine })
    expect(names.output).toHaveLength(5)
    expect(names.metadata.visited).toBeLessThanOrEqual(32)
    expect(names.metadata.read).toBe(0)
    if (engine === "auto") expect((await grep({ pattern: "no-such-token" })).metadata).toMatchObject({ native: true, read: 0, scanned: 121, complete: true })
  })
  it("honors global, nested and negated ignores and discloses read authorization", async () => {
    mkdirSync(join(root, ".git")); mkdirSync(join(root, "nested"))
    writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded")
    writeFileSync(join(home, "excluded"), "global.txt\n")
    writeFileSync(join(root, ".gitignore"), "*.tmp\n")
    writeFileSync(join(root, "nested", ".ignore"), "!keep.tmp\n")
    for (const name of ["global.txt", "skip.tmp", "keep.tmp"]) writeFileSync(join(root, "nested", name), "token")
    const found = await grep({ pattern: "token" })
    expect(found.output).toMatchObject([{ entry: { path: join("nested", "keep.tmp") } }])
    expect(found.metadata.external).toBeGreaterThan(0)
    await expect(runForgeSearch("grep", { pattern: "token" }, root, "deny", async (raw: any) => {
      if (raw.action === "external_directory") throw new Error("denied")
    }, undefined, { engine })).rejects.toMatchObject({ result: { metadata: { read: 0, status: "failed" } } })
  })
})

it("keeps verified partial rows when a later approval times out and ignores its late resolution", async () => {
  // A full directory of local files before a junction is not guaranteed by
  // readdir ordering. Explicitly check cancellation even if the link is first.
  mkdirSync(join(base, "outside"))
  writeFileSync(join(base, "outside", "secret"), "token secret")
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `a${i}`), "token")
  symlinkSync(join(base, "outside"), join(root, "z"), "junction")
  let resolve!: () => void, asked = 0
  const result = await runForgeSearch("grep", { pattern: "token" }, root, "late", async (raw: any) => {
    if (raw.action === "external_directory") { asked++; await new Promise<void>(r => { resolve = r }) }
  }, undefined, { timeoutMs: 800 }).then(() => { throw new Error("unexpected success") }, e => e)
  expect(result.kind).toBe("timed_out")
  expect(result.message).not.toMatch(/No matches found|token secret/)
  expect(result.message).toContain("Do not retry unchanged")
  if (result.result.output.length) expect(result.message).toContain("Line 1: token")
  resolve(); await new Promise(r => setImmediate(r))
  expect(asked).toBe(1)
})

it("expires in the process queue without authorization and releases all slots", async () => {
  for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) await acquireEngineSlot()
  const ask = vi.fn(allow)
  try {
    await expect(runForgeSearch("grep", { pattern: "x" }, root, "queued", ask, undefined, { timeoutMs: 30 })).rejects.toMatchObject({ kind: "timed_out" })
    expect(ask).not.toHaveBeenCalled()
  } finally { for (let i = 0; i < ENGINE_GLOBAL_LIMIT; i++) releaseEngineSlot() }
  expect((await runForgeSearch("grep", { pattern: "x" }, root, "next", allow)).metadata.complete).toBe(true)
})

it("retains find entries already emitted before an ordinary concurrent replacement", async () => {
  const outside = join(base, "outside"), denied = join(base, "denied")
  mkdirSync(outside); mkdirSync(denied)
  symlinkSync(outside, join(root, "a"), "junction")
  const victim = join(root, "b.txt")
  writeFileSync(victim, "safe")
  let changed = false
  const result = await runForgeSearch("glob", { pattern: "*.txt" }, root, "race", async (raw: any) => {
    if (raw.action !== "external_directory") return
    expect(raw.resources.join("")).toContain("outside")
    unlinkSync(victim); symlinkSync(denied, victim, "junction"); changed = true
  })
  expect(changed).toBe(true)
  expect(result.output).toEqual([{ path: "b.txt", type: "file" }])
  expect(result.metadata).toMatchObject({ native: true, read: 0, complete: true })
})
