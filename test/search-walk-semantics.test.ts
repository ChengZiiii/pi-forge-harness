import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { lstat, readFile, realpath } from "node:fs/promises"
import { runForgeSearch } from "../src/forge/tools/index.js"
import { NativeSearchProcess } from "../src/forge/tools/search-native.js"
import { authorizedSearch } from "../src/forge/tools/search-authorized.js"
import { SearchResults } from "../src/forge/tools/search-results.js"
import { clearSessionGrants, clearSessionOrdinaryGrants, searchPermission } from "../src/forge/permission-policy.js"
import { setSessionPermissionOverride } from "../src/forge/permission-mode.js"

const fsSpy = vi.hoisted(() => ({
  opened: [] as string[],
  bytes: new Map<string, number>(),
  beforeOpen: new Map<string, () => void>(),
  afterOpen: new Map<string, () => void>(),
}))
const mode = vi.hoisted(() => vi.fn(() => "standard" as const))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async open(path: any, flags: any, openMode?: any) {
      const canonical = resolve(String(path))
      const key = canonical.toLowerCase()
      fsSpy.opened.push(canonical)
      fsSpy.beforeOpen.get(key)?.()
      const handle = await actual.open(path, flags, openMode)
      fsSpy.afterOpen.get(key)?.()
      return {
        stat: (opts: any) => handle.stat(opts),
        read: async (...args: any[]) => {
          const result = await handle.read(...args)
          fsSpy.bytes.set(key, (fsSpy.bytes.get(key) ?? 0) + (result.bytesRead ?? 0))
          return result
        },
        close: () => handle.close(),
      }
    },
  }
})

vi.mock("../src/forge/permission-mode.js", async original => ({
  ...await original<typeof import("../src/forge/permission-mode.js")>(),
  resolvePermission: () => {
    const value = mode()
    return value === "session"
      ? { mode: "standard", source: "global", legacy: true, sessionMemory: true }
      : value === "standard"
        ? { mode: "standard", source: "global", legacy: false, sessionMemory: false }
        : { mode: value, source: "global", legacy: false, sessionMemory: false }
  },
  clearSessionPermissionState: () => {},
}))

const norm = (p: string) => resolve(p).toLowerCase()
const wasOpened = (p: string) => fsSpy.opened.some((opened) => norm(opened) === norm(p))
const bytesRead = (p: string) => fsSpy.bytes.get(norm(p)) ?? 0
const rel = (base: string, p: string) => relative(base, p).split(sep).join("/")
const paths = (result: { output: unknown[] }) =>
  result.output.map((item: any) => item?.entry?.path ?? item?.path ?? item?.entry).sort()
const externalRequests = (asks: any[]) => asks.filter((raw) => raw?.action === "external_directory")
const metadataFingerprints = (asks: any[]) =>
  externalRequests(asks)
    .filter((raw) => raw.purpose === "git-config" || raw.purpose === "git-ignore")
    .map((raw) => `${raw.purpose}:${(raw.resources ?? []).join(",")}`)
    .sort()

let base: string
let root: string
let home: string

const allow = async () => {}

async function search(kind: "grep" | "glob", input: any, asks: any[], engine: "auto" | "builtin-js" = "auto", dir = root) {
  return runForgeSearch(kind, input, dir, "walk", async (raw) => { asks.push(raw) }, undefined, { engine })
}

async function failure(kind: "grep" | "glob", input: any, asks: any[], engine: "auto" | "builtin-js" = "auto") {
  return search(kind, input, asks, engine).then(
    () => { throw new Error("expected search to fail") },
    (error) => error,
  )
}

beforeEach(() => {
  fsSpy.opened.length = 0
  fsSpy.bytes.clear()
  fsSpy.beforeOpen.clear()
  fsSpy.afterOpen.clear()
  mode.mockReturnValue("standard")
  setSessionPermissionOverride("walk-mode", undefined)
  base = mkdtempSync(join(tmpdir(), "forge-walk-"))
  root = join(base, "project")
  home = join(base, "home")
  mkdirSync(root)
  mkdirSync(home)
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home)
  vi.stubEnv("HOME", home)
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"))
})

afterEach(() => {
  vi.unstubAllEnvs()
  clearSessionGrants("walk")
  clearSessionGrants("walk-mode")
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
})

it("searches a directory literally named null", async () => {
  mkdirSync(join(root, "null"))
  writeFileSync(join(root, "null", "found.txt"), "needle")
  writeFileSync(join(root, "outside.txt"), "outside")
  const result = await search("glob", { path: "null", pattern: "*.txt" }, [], "builtin-js")
  expect(paths(result)).toEqual(["found.txt"])
})

it.skipIf(process.platform !== "win32")("searches the same Windows directory with different casing", async () => {
  writeFileSync(join(root, "found.txt"), "needle")
  const result = await search("grep", { pattern: "needle", follow: false }, [], "builtin-js", root.toUpperCase())
  expect(paths(result)).toEqual(["found.txt"])
})

function buildIgnoreTree() {
  mkdirSync(join(root, ".git"))
  mkdirSync(join(root, "nested", ".hiddendir"), { recursive: true })
  mkdirSync(join(root, "ignored-dir"))
  writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded\n")
  writeFileSync(join(home, "excluded"), "global.txt\n")
  writeFileSync(join(root, ".gitignore"), "*.tmp\nignored-dir/\n")
  writeFileSync(join(root, "nested", ".ignore"), "!keep.tmp\n")
  for (const p of [
    "global.txt", "skip.tmp", "visible.ts", ".hidden-root.ts", "ignored-dir/hit.ts",
    "nested/global.txt", "nested/skip.tmp", "nested/keep.tmp", "nested/visible.ts",
    "nested/other.md", "nested/.hidden.txt", "nested/.hiddendir/.hidden.ts",
  ]) writeFileSync(join(root, p), "token\n")
}

describe("grep glob intersects ignore rules", () => {
  it.each(["auto", "builtin-js"] as const)("matches no-glob ignores, metadata approval and reads in %s", async (engine) => {
    buildIgnoreTree()
    const baselineAsks: any[] = []
    const baseline = await search("grep", { pattern: "token" }, baselineAsks, engine)
    const baselinePaths = paths(baseline)
    expect(baselinePaths).toEqual([
      ".hidden-root.ts",
      join("nested", ".hidden.txt"),
      join("nested", ".hiddendir", ".hidden.ts"),
      join("nested", "keep.tmp"),
      join("nested", "other.md"),
      join("nested", "visible.ts"),
      "visible.ts",
    ])
    expect(metadataFingerprints(baselineAsks)).toHaveLength(2)
    expect(new Set(metadataFingerprints(baselineAsks)).size).toBe(2)

    const allAsks: any[] = []
    const all = await search("grep", { pattern: "token", include: "**/*" }, allAsks, engine)
    expect(paths(all)).toEqual(baselinePaths)
    expect(metadataFingerprints(allAsks)).toEqual(metadataFingerprints(baselineAsks))

    const narrowAsks: any[] = []
    const narrow = await search("grep", { pattern: "token", include: "**/*.tmp" }, narrowAsks, engine)
    expect(paths(narrow)).toEqual([join("nested", "keep.tmp")])
    expect(metadataFingerprints(narrowAsks)).toHaveLength(2)
    expect(wasOpened(join(root, "nested", "skip.tmp"))).toBe(false)
    expect(wasOpened(join(root, "ignored.tmp"))).toBe(false)
    expect(wasOpened(join(root, "nested", "keep.tmp"))).toBe(engine === "builtin-js")
    expect(wasOpened(join(root, "nested", "global.txt"))).toBe(false)
    expect(wasOpened(join(root, "ignored-dir", "hit.ts"))).toBe(false)

    const hiddenAsks: any[] = []
    const noHidden = await search("grep", { pattern: "token", include: "**/*", hidden: false }, hiddenAsks, engine)
    expect(paths(noHidden)).toEqual([
      join("nested", "keep.tmp"),
      join("nested", "other.md"),
      join("nested", "visible.ts"),
      "visible.ts",
    ])
  })

  it.each(["auto", "builtin-js"] as const)("keeps nested-repository global and local ignores under all-match glob in %s", async (engine) => {
    mkdirSync(join(root, "nestedrepo", "sub"), { recursive: true })
    mkdirSync(join(root, "nestedrepo", ".git"))
    writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded\n")
    writeFileSync(join(home, "excluded"), "global.txt\n")
    writeFileSync(join(root, "nestedrepo", ".gitignore"), "skip.log\n")
    for (const p of [
      "global.txt", "outer.txt",
      "nestedrepo/global.txt", "nestedrepo/kept.txt", "nestedrepo/skip.log", "nestedrepo/kept.log",
      "nestedrepo/sub/global.txt", "nestedrepo/sub/kept2.txt",
    ]) writeFileSync(join(root, p), "token\n")
    const expected = ["global.txt", "outer.txt", join("nestedrepo", "kept.log"), join("nestedrepo", "kept.txt"), join("nestedrepo", "sub", "kept2.txt")].sort()
    const baseAsks: any[] = []
    const baseline = await search("grep", { pattern: "token" }, baseAsks, engine)
    expect(paths(baseline)).toEqual(expected)
    const asks: any[] = []
    const filtered = await search("grep", { pattern: "token", include: "**/*" }, asks, engine)
    expect(paths(filtered)).toEqual(expected)
    expect(metadataFingerprints(asks)).toEqual(metadataFingerprints(baseAsks))
    expect(wasOpened(join(root, "nestedrepo", "global.txt"))).toBe(false)
    expect(wasOpened(join(root, "nestedrepo", "skip.log"))).toBe(false)
    expect(wasOpened(join(root, "global.txt"))).toBe(engine === "builtin-js")
  })

  it("keeps find filename scope with no ignore metadata reads and early enumeration", async () => {
    mkdirSync(join(root, ".git"))
    writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded\n")
    writeFileSync(join(home, "excluded"), "global.txt\n")
    writeFileSync(join(root, ".gitignore"), "*.tmp\n")
    writeFileSync(join(root, "ignored.tmp"), "token\n")
    writeFileSync(join(root, "kept.ts"), "token\n")
    const asks: any[] = []
    const found = await search("glob", { pattern: "*.tmp" }, asks)
    expect(paths(found)).toEqual(["ignored.tmp"])
    expect(found.metadata).toMatchObject({ read: 0, external: 0, complete: true })
    expect(metadataFingerprints(asks)).toEqual([])
    expect(fsSpy.opened).toEqual([])

    const dense = join(base, "dense-find")
    mkdirSync(dense)
    for (let i = 0; i < 120; i++) writeFileSync(join(dense, `${i}.txt`), "needle\n")
    fsSpy.opened.length = 0
    const limited = await runForgeSearch("glob", { pattern: "*.txt", limit: 5 }, dense, "walk", allow, undefined, { engine: "auto" })
    expect(limited.output).toHaveLength(5)
    expect(limited.metadata.visited).toBeLessThan(100)
    expect(limited.metadata.read).toBe(0)

    const denseGrep = await runForgeSearch("grep", { pattern: "needle", include: "**/*.txt", limit: 5 }, dense, "walk", allow, undefined, { engine: "auto" })
    expect(denseGrep.output).toHaveLength(5)
    expect(denseGrep.metadata.read).toBeLessThanOrEqual(100)
  })

  it.each(["standard", "session", "readOnly", "yolo"] as const)("keeps metadata approval single-purpose in %s mode", async (permissionMode) => {
    buildIgnoreTree()
    mode.mockReturnValue(permissionMode)
    const asked: string[] = []
    const ask = vi.fn(async (resources: string[], _signal: AbortSignal, purpose: string) => {
      asked.push(`${purpose}:${resources.join(",")}`)
      return true
    })
    const access = searchPermission({ project: root, sessionId: "walk-mode", principal: "main", action: "grep", ask })
    const result = await runForgeSearch("grep", { pattern: "token", include: "**/*" }, root, "walk", access.assert, access.signal, { engine: "auto" })
    expect(paths(result)).not.toContain(join("nested", "skip.tmp"))
    expect(paths(result)).not.toContain(join("nested", "global.txt"))
    expect(paths(result)).toContain(join("nested", "keep.tmp"))
    expect(new Set(asked).size).toBe(asked.length)
    expect(ask).toHaveBeenCalledTimes(permissionMode === "readOnly" || permissionMode === "yolo" ? 0 : 2)
  })
})

describe("search approval lifetime", () => {
  it("discards partial matches when permission expires during cleanup", async () => {
    const body = join(base, "secret.txt")
    writeFileSync(body, "needle private text\n")
    const access = searchPermission({ project: root, sessionId: "walk-mode", principal: "main", action: "grep", ask: async () => true })
    const check = access.assert.checkAuthorization
    access.assert.checkAuthorization = signal => {
      if (signal.aborted) clearSessionOrdinaryGrants("walk-mode")
      check(signal)
    }
    const run = runForgeSearch("grep", { pattern: "needle", path: body, limit: 1 }, root, "walk", access.assert, access.signal, { engine: "builtin-js" })
    await expect(run).rejects.toMatchObject({ result: { output: [], content: expect.not.stringContaining("private text") } })
    expect(bytesRead(body)).toBeGreaterThan(0)
  })

  it.each(["ordinary", "trust", "metadata-only", "after-open"] as const)("rechecks access after %s changes", async change => {
    mode.mockReturnValue("session")
    const dir = change === "metadata-only" ? root : join(base, "outside")
    mkdirSync(dir, { recursive: true })
    const body = join(dir, "secret.txt")
    writeFileSync(body, "needle\n")
    writeFileSync(join(home, ".gitconfig"), "")
    let trusted = true
    const prompts: string[] = []
    const revoke = () => clearSessionOrdinaryGrants("walk-mode")
    const access = searchPermission({
      project: root, sessionId: "walk-mode", principal: "main", action: "grep",
      permissionOwner: { sessionId: "walk-mode", project: root, isProjectTrusted: () => trusted },
      ask: async (_resources, _signal, purpose) => {
        prompts.push(purpose)
        if (purpose === "git-config") {
          if (change === "trust") trusted = false
          else if (change !== "after-open") revoke()
        }
        return true
      },
    })
    if (change === "after-open") fsSpy.afterOpen.set(norm(body), revoke)
    const run = runForgeSearch("grep", { pattern: "needle", path: dir }, root, "walk", access.assert, access.signal, { engine: "builtin-js", fastPath: false })
    if (change === "metadata-only") {
      expect((await run).output).toHaveLength(1)
      expect(prompts).toEqual(["git-config"])
    } else {
      await expect(run).rejects.toThrow(/denied|authorization changed/i)
      expect(prompts).toEqual(["directory", "git-config"])
      expect(wasOpened(body)).toBe(change === "after-open")
      expect(bytesRead(body)).toBe(0)
    }
  })
})

describe("follow:false rejects linked roots and parent segments before access", () => {
  function buildLinkTree() {
    const outside = join(base, "outside")
    mkdirSync(join(outside, "sub"), { recursive: true })
    mkdirSync(join(root, "local"), { recursive: true })
    writeFileSync(join(outside, "secret.txt"), "needle\n")
    writeFileSync(join(outside, "sub", "deep.txt"), "needle\n")
    writeFileSync(join(root, "local", "file.txt"), "needle\n")
    symlinkSync(outside, join(root, "link"), "junction")
    return outside
  }

  for (const kind of ["grep", "glob"] as const) {
    it.each(["auto", "builtin-js"] as const)(`${kind} rejects explicit and parent links in %s`, async (engine) => {
      const outside = buildLinkTree()
      const input = (path: string) => (kind === "grep" ? { pattern: "needle", path, follow: false } : { pattern: "*", path, follow: false })
      // Raw path strings: join() would collapse "missing/.." before the product
      // sees it, and the upstream callers forward params.path verbatim.
      for (const path of [
        "link",
        "link/sub",
        "link/secret.txt",
        "missing/../link/sub",
        "link/../local",
      ]) {
        fsSpy.opened.length = 0
        fsSpy.bytes.clear()
        const asks: any[] = []
        const error = await failure(kind, input(path), asks, engine)
        expect(error.result.metadata).toMatchObject({ status: "failed", complete: false, read: 0 })
        expect(error.message).toMatch(/symbolic link|junction/i)
        expect(error.message).toMatch(/real path/i)
        expect(externalRequests(asks)).toEqual([])
        expect(wasOpened(join(outside, "secret.txt"))).toBe(false)
        expect(wasOpened(join(outside, "sub", "deep.txt"))).toBe(false)
        expect(bytesRead(join(outside, "secret.txt"))).toBe(0)
        expect(bytesRead(join(outside, "sub", "deep.txt"))).toBe(0)
      }
    })
  }

  it("reads zero body bytes when an external file target is denied", async () => {
    const outside = join(base, "outside")
    mkdirSync(outside)
    const secret = join(outside, "secret.txt")
    writeFileSync(secret, "needle must not be read\n")
    fsSpy.opened.length = 0
    fsSpy.bytes.clear()
    const asks: any[] = []
    const error = await runForgeSearch("grep", { pattern: "needle", path: secret }, root, "walk-denied", async (raw: any) => {
      asks.push(raw)
      if (raw.action === "external_directory") throw new Error("denied")
    }, undefined, { engine: "auto" }).then(() => null, (caught) => caught)
    expect(error).not.toBeNull()
    expect(error.result.metadata).toMatchObject({ status: "failed", complete: false, read: 0, matches: 0 })
    expect(externalRequests(asks)).toContainEqual(expect.objectContaining({ purpose: "file", resources: [secret] }))
    expect(wasOpened(secret)).toBe(false)
    expect(bytesRead(secret)).toBe(0)
  })

  it("still searches an unlinked explicit root with follow:false", async () => {
    mkdirSync(join(root, "normal"))
    writeFileSync(join(root, "normal", "file.txt"), "needle\n")
    const result = await search("grep", { pattern: "needle", path: "normal", follow: false }, [])
    expect(paths(result)).toEqual(["file.txt"])
    expect(result.metadata).toMatchObject({ complete: true, matches: 1 })
  })

  it("rejects a parent redirected after the initial scope check before any external authorization", async () => {
    const project = resolve(process.cwd(), ".fake-walk-project")
    const container = join(project, "container")
    const rootPath = join(container, "sub")
    const outside = resolve(process.cwd(), ".fake-walk-outside", "sub")
    const makeInfo = (directory: boolean, file: boolean, link = false, ino = 1n) => ({
      ino, dev: 1n, size: 0,
      isDirectory: () => directory, isFile: () => file, isSymbolicLink: () => link,
    })
    for (const kind of ["grep", "glob"] as const) {
      const asserts: any[] = []
      let reads = 0, lists = 0
      const seams: any = {
        async realpath(p: string) {
          return p === rootPath ? outside : p
        },
        async stat(p: string) {
          if (p === rootPath || p === container || p === project) return makeInfo(true, false)
          return makeInfo(false, true)
        },
        async *list() { lists++; yield* [] as string[] },
        async read() { reads++; return Buffer.alloc(0) },
        async assert(raw: unknown) { asserts.push(raw) },
        async grep() {},
        check() {},
        signal: new AbortController().signal,
        globalIgnore: { home: resolve(process.cwd(), ".fake-home") },
        matcher: { async matchBatch(tests: any[]) { return tests.map(() => false) } },
      }
      const input = kind === "grep"
        ? { pattern: "needle", path: join("container", "sub"), follow: false }
        : { pattern: "*", path: join("container", "sub"), follow: false }
      const results = new SearchResults(kind, input, project)
      const error = await authorizedSearch(
        kind, input,
        { sessionID: "s", agent: "a", messageID: "m", id: "i" },
        project, project, seams, results,
      ).then(() => undefined, (e) => e)
      expect(error).toBeInstanceOf(Error)
      expect(error.message).toMatch(/symbolic link|junction/i)
      expect(error.message).toMatch(/real path/i)
      expect(asserts.filter((raw) => raw?.action === "external_directory")).toEqual([])
      expect(asserts).toEqual([])
      expect(reads).toBe(0)
      expect(lists).toBe(0)
    }
  })

  it("keeps authorized follow:true with real-identity dedupe and cycle termination", async () => {
    const outside = join(base, "outside")
    mkdirSync(join(outside, "sub"), { recursive: true })
    writeFileSync(join(outside, "secret.txt"), "needle\n")
    writeFileSync(join(outside, "sub", "deep.txt"), "needle\n")
    symlinkSync(outside, join(root, "link"), "junction")
    const asks: any[] = []
    const followed = await search("grep", { pattern: "needle", path: "link", follow: true }, asks)
    expect(paths(followed)).toEqual(["secret.txt", join("sub", "deep.txt")])
    const external = externalRequests(asks)
    expect(external.length).toBeGreaterThanOrEqual(1)
    expect(external[0].resources.join("")).toContain("outside")
    expect(wasOpened(join(outside, "secret.txt"))).toBe(true)

    const aliasRoot = join(base, "alias-project")
    mkdirSync(join(aliasRoot, "sub"), { recursive: true })
    writeFileSync(join(aliasRoot, "sub", "file.txt"), "needle\n")
    symlinkSync(join(aliasRoot, "sub"), join(aliasRoot, "alias"), "junction")
    const alias = await search("grep", { pattern: "needle", follow: true }, [], "auto", aliasRoot)
    expect(paths(alias)).toEqual([join("sub", "file.txt")])
    expect(alias.metadata).toMatchObject({ duplicates: 1, complete: true })

    // Parallel native traversal can report either hard-link representative.
    for (const [label, original, duplicate] of [
      ["orig-first", "orig.txt", "hard.txt"],
      ["hard-first", "hard.txt", "orig.txt"],
    ] as const) {
      const hardRoot = join(base, `hard-${label}`)
      mkdirSync(hardRoot)
      writeFileSync(join(hardRoot, original), "needle\n")
      linkSync(join(hardRoot, original), join(hardRoot, duplicate))
      for (const engine of ["auto", "builtin-js"] as const) {
        const hard = await search("grep", { pattern: "needle" }, [], engine, hardRoot)
        expect(paths(hard)).toEqual([expect.stringMatching(/^(hard|orig)\.txt$/)])
        expect(hard.metadata).toMatchObject({ duplicates: 1, read: engine === "auto" ? 0 : 1, native: engine === "auto", complete: true })
      }
    }

    const cycleRoot = join(base, "cycle-project")
    mkdirSync(join(cycleRoot, "sub"), { recursive: true })
    writeFileSync(join(cycleRoot, "sub", "file.txt"), "needle\n")
    symlinkSync(cycleRoot, join(cycleRoot, "loop"), "junction")
    const cycle = await search("grep", { pattern: "needle", follow: true }, [], "auto", cycleRoot)
    expect(paths(cycle)).toEqual([join("sub", "file.txt")])
    expect(cycle.metadata).toMatchObject({ complete: true })
  })
})

describe("ordinary concurrent replacement", () => {
  it("skips a disappearing candidate and keeps other results", async () => {
    const gone = join(root, "gone.txt")
    writeFileSync(gone, "needle gone")
    writeFileSync(join(root, "kept.txt"), "needle kept")
    fsSpy.beforeOpen.set(norm(gone), () => { fsSpy.beforeOpen.delete(norm(gone)); unlinkSync(gone) })
    const result = await runForgeSearch("grep", { pattern: "needle" }, root, "walk", allow, undefined, { engine: "builtin-js", fastPath: false })
    expect(paths(result)).toEqual(["kept.txt"])
    expect(result.metadata).toMatchObject({ matches: 1, skipped: 1, complete: false })
  })

  it("reports what rg actually reads without reopening the replacement in the host", async () => {
    const target = join(root, "target.txt")
    writeFileSync(target, "needle original\n")
    const original = NativeSearchProcess.prototype.launch
    const launch = vi.spyOn(NativeSearchProcess.prototype, "launch").mockImplementationOnce(function (this: NativeSearchProcess, ...args) {
      renameSync(target, join(base, "old"))
      writeFileSync(target, "needle replaced\n")
      return original.apply(this, args)
    })
    try {
      const result = await search("grep", { pattern: "needle" }, [])
      expect(result.metadata).toMatchObject({ native: true, complete: true, matches: 1, read: 0 })
      expect(result.output).toMatchObject([{ text: "needle replaced\n" }])
      expect(wasOpened(target)).toBe(false)
    } finally { launch.mockRestore() }
  })

  it("detects a path replaced after open before any target bytes are accepted", async () => {
    const target = join(root, "target.txt")
    writeFileSync(target, "needle original\n")
    fsSpy.afterOpen.set(norm(target), () => {
      fsSpy.afterOpen.delete(norm(target))
      unlinkSync(target)
      symlinkSync(root, target, "junction")
    })
    const asks: any[] = []
    const error = await failure("grep", { pattern: "needle" }, asks, "builtin-js")
    expect(error.result.metadata).toMatchObject({ status: "failed", complete: false, matches: 0 })
    expect(error.message).toMatch(/Search target changed/)
    expect(error.result.output).toEqual([])
    expect(bytesRead(target)).toBe(0)
  })
})
