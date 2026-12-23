import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
// Default product entry: always test src. First-failure evidence runs may
// temporarily point at the pinned candidate snapshot, then restore this import.
import { runForgeSearch } from "../src/forge/tools/index.js"

const fsSpy = vi.hoisted(() => ({ opened: [] as string[], listed: [] as string[] }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async open(path: any, flags: any, mode?: any) {
      fsSpy.opened.push(resolve(String(path)))
      return actual.open(path, flags, mode)
    },
    async opendir(path: any, options?: any) {
      fsSpy.listed.push(resolve(String(path)))
      return options === undefined ? actual.opendir(path) : actual.opendir(path, options)
    },
  }
})

const allow = async () => {}
const norm = (p: string) => resolve(p).toLowerCase()
const wasOpened = (p: string) => fsSpy.opened.some((opened) => norm(opened) === norm(p))
const wasListed = (p: string) => fsSpy.listed.some((listed) => norm(listed) === norm(p))
const outputPaths = (result: { output: unknown[] }) =>
  result.output.map((item: any) => item.entry?.path ?? item.path ?? item.entry).sort()

let base: string
let root: string
let home: string

beforeEach(() => {
  fsSpy.opened.length = 0
  fsSpy.listed.length = 0
  base = mkdtempSync(join(tmpdir(), "forge-semantics-"))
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

async function search(kind: "grep" | "glob", input: any, asks: any[] = []) {
  const assert = async (raw: any) => { asks.push(raw) }
  return runForgeSearch(kind, input, root, "semantics", assert, undefined, { engine: "auto" })
}

function externalRequests(asks: any[]) {
  return asks.filter((raw) => raw?.action === "external_directory")
}

function externalMetadataFingerprints(asks: any[]) {
  return externalRequests(asks)
    .filter((raw) => raw.purpose === "git-config" || raw.purpose === "git-ignore")
    .map((raw) => `${raw.purpose}:${(raw.resources ?? []).join(",")}`)
    .sort()
}

function buildIgnoreTree() {
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, "nested"))
  writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded\n")
  writeFileSync(join(home, "excluded"), "global.txt\n")
  writeFileSync(join(root, ".gitignore"), "*.tmp\n")
  writeFileSync(join(root, "nested", ".ignore"), "!keep.tmp\n")
  for (const name of ["global.txt", "skip.tmp", "keep.tmp", "visible.ts", "other.md"]) {
    writeFileSync(join(root, "nested", name), "token\n")
  }
  writeFileSync(join(root, "ignored.tmp"), "token\n")
  writeFileSync(join(root, "visible.ts"), "token\n")
}

describe("grep glob intersects ignore rules without widening permissions or reads", () => {
  it("baseline: no glob honors global, nested and negated ignores with metadata authorization", async () => {
    buildIgnoreTree()
    const asks: any[] = []
    const result = await search("grep", { pattern: "token" }, asks)
    expect(outputPaths(result)).toEqual([
      join("nested", "keep.tmp"),
      join("nested", "other.md"),
      join("nested", "visible.ts"),
      "visible.ts",
    ])
    expect(externalMetadataFingerprints(asks).length).toBeGreaterThanOrEqual(2)
    expect(result.metadata).toMatchObject({ complete: true, skipped: 0 })
    expect(wasOpened(join(root, "nested", "skip.tmp"))).toBe(false)
    expect(wasOpened(join(root, "nested", "global.txt"))).toBe(false)
    expect(wasOpened(join(root, "nested", "keep.tmp"))).toBe(false)
  })

  it("all-match glob **/* returns the same ignored set and permissions as no glob", async () => {
    buildIgnoreTree()
    const baselineAsks: any[] = []
    const baseline = await search("grep", { pattern: "token" }, baselineAsks)
    const baselineOpened = [...fsSpy.opened]
    fsSpy.opened.length = 0
    const asks: any[] = []
    const result = await search("grep", { pattern: "token", include: "**/*" }, asks)
    expect(
      outputPaths(result),
      `metadata=${JSON.stringify({ read: result.metadata.read, skipped: result.metadata.skipped, binary: result.metadata.binary, external: result.metadata.external })}; external=${JSON.stringify(externalMetadataFingerprints(asks))}; baselineExternal=${JSON.stringify(externalMetadataFingerprints(baselineAsks))}; opened=${JSON.stringify([...fsSpy.opened].map(norm))}`,
    ).toEqual(outputPaths(baseline))
    expect(outputPaths(result)).not.toContain(join("nested", "skip.tmp"))
    expect(outputPaths(result)).not.toContain(join("nested", "global.txt"))
    expect(outputPaths(result)).not.toContain("ignored.tmp")
    expect(externalMetadataFingerprints(asks)).toEqual(externalMetadataFingerprints(baselineAsks))
    expect(wasOpened(join(root, "nested", "skip.tmp"))).toBe(false)
    expect(wasOpened(join(root, "nested", "global.txt"))).toBe(false)
    expect([...fsSpy.opened].map(norm).sort()).toEqual(baselineOpened.map(norm).sort())
  })

  it("narrow glob **/*.tmp intersects ignores and keeps metadata authorization", async () => {
    buildIgnoreTree()
    const asks: any[] = []
    const result = await search("grep", { pattern: "token", include: "**/*.tmp" }, asks)
    expect(
      outputPaths(result),
      `metadata=${JSON.stringify({ read: result.metadata.read, skipped: result.metadata.skipped, binary: result.metadata.binary, external: result.metadata.external })}; external=${JSON.stringify(externalMetadataFingerprints(asks))}; opened=${JSON.stringify([...fsSpy.opened].map(norm))}`,
    ).toEqual([join("nested", "keep.tmp")])
    expect(outputPaths(result)).not.toContain(join("nested", "skip.tmp"))
    expect(externalMetadataFingerprints(asks).length).toBeGreaterThanOrEqual(2)
    expect(wasOpened(join(root, "nested", "skip.tmp"))).toBe(false)
    expect(wasOpened(join(root, "ignored.tmp"))).toBe(false)
    expect(wasOpened(join(root, "nested", "keep.tmp"))).toBe(false)
  })
})

describe("follow:false rejects explicit linked roots and parent link segments before access", () => {
  function buildLinkTree() {
    const outside = join(base, "outside")
    mkdirSync(join(outside, "sub"), { recursive: true })
    writeFileSync(join(outside, "secret.txt"), "needle\n")
    writeFileSync(join(outside, "sub", "deep.txt"), "needle\n")
    symlinkSync(outside, join(root, "link"), "junction")
    return outside
  }

  for (const kind of ["grep", "glob"] as const) {
    const input = (path: string) =>
      kind === "grep" ? { pattern: "needle", path, follow: false } : { pattern: "*", path, follow: false }

    it(`${kind}: explicit symlink root rejects without external permission or target reads`, async () => {
      const outside = buildLinkTree()
      const asks: any[] = []
      const outcome = await search(kind, input("link"), asks).then(
        (result) => ({ ok: true as const, result }),
        (error) => ({ ok: false as const, error }),
      )
      expect(outcome.ok, `unexpected success; external=${JSON.stringify(externalRequests(asks))}; opened=${JSON.stringify(fsSpy.opened)}; listed=${JSON.stringify(fsSpy.listed)}`).toBe(false)
      const error = (outcome as { ok: false; error: any }).error
      expect(error.result?.metadata).toMatchObject({ status: "failed", complete: false, read: 0 })
      expect(error.message).toMatch(/symbolic link|junction/i)
      expect(error.message).toMatch(/real path/i)
      expect(externalRequests(asks)).toEqual([])
      expect(wasOpened(join(outside, "secret.txt"))).toBe(false)
      expect(wasOpened(join(outside, "sub", "deep.txt"))).toBe(false)
      expect(wasListed(outside)).toBe(false)
      expect(wasListed(join(outside, "sub"))).toBe(false)
    })

    it(`${kind}: parent segment junction rejects without external permission or target reads`, async () => {
      const outside = buildLinkTree()
      const asks: any[] = []
      const outcome = await search(kind, input(join("link", "sub")), asks).then(
        (result) => ({ ok: true as const, result }),
        (error) => ({ ok: false as const, error }),
      )
      expect(outcome.ok, `unexpected success; external=${JSON.stringify(externalRequests(asks))}; opened=${JSON.stringify(fsSpy.opened)}; listed=${JSON.stringify(fsSpy.listed)}`).toBe(false)
      const error = (outcome as { ok: false; error: any }).error
      expect(error.result?.metadata).toMatchObject({ status: "failed", complete: false, read: 0 })
      expect(error.message).toMatch(/symbolic link|junction/i)
      expect(error.message).toMatch(/real path/i)
      expect(externalRequests(asks)).toEqual([])
      expect(wasOpened(join(outside, "sub", "deep.txt"))).toBe(false)
      expect(wasListed(outside)).toBe(false)
      expect(wasListed(join(outside, "sub"))).toBe(false)
    })
  }
})

describe("grep result copy distinguishes eligible text, binary exclusion and partial coverage", () => {
  it("binary-only no-match states eligible text no-match and reports the excluded count", async () => {
    writeFileSync(join(root, "only.bin"), Buffer.concat([Buffer.from("needle"), Buffer.from([0]), Buffer.from("tail")]))
    const result = await search("grep", { pattern: "needle" })
    expect(result.metadata).toMatchObject({ complete: true, status: "completed", matches: 0, binary: 1, skipped: 0 })
    const summary = result.content.split("\n").find((line: string) => /no .*matches found/i.test(line))
    expect(summary, "an explicit eligible-text no-match summary line").toBeDefined()
    expect(summary).toMatch(/eligible text/i)
    expect(result.content).toContain("1 binary excluded")
  })

  it("partial result names coverage reason and never claims definite absence", async () => {
    writeFileSync(join(root, "a.txt"), "needle\n")
    writeFileSync(join(root, "b.txt"), "needle\n")
    const result = await search("grep", { pattern: "needle", limit: 1 })
    expect(result.metadata).toMatchObject({
      complete: false,
      status: "partial",
      reason: "result limit reached",
      matches: 1,
      binary: 0,
      skipped: 0,
    })
    expect(result.content).toContain("partial:")
    expect(result.content).toContain("result limit reached")
    expect(result.content).toContain("possibly incomplete")
    expect(result.content).not.toContain("No matches found")
    expect(result.output).toHaveLength(result.metadata.matches)
  })
})
