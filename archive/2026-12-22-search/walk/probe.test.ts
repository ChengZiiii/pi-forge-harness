import { expect, it, vi } from "vitest"
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve, sep } from "node:path"
import { runForgeSearch } from "../../../src/forge/tools/index.js"

const fsSpy = vi.hoisted(() => ({
  opened: [] as string[],
  bytesRead: 0,
  beforeOpen: new Map<string, (count: number) => void>(),
  afterOpen: new Map<string, (count: number) => void>(),
  beforeRead: new Map<string, (count: number) => void>(),
}))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    async open(path: any, flags: any, mode?: any) {
      const canonical = resolve(String(path))
      const key = canonical.toLowerCase()
      fsSpy.opened.push(canonical)
      const count = fsSpy.opened.filter((p) => p.toLowerCase() === key).length
      fsSpy.beforeOpen.get(key)?.(count)
      const handle = await actual.open(path, flags, mode)
      fsSpy.afterOpen.get(key)?.(count)
      let reads = 0
      return {
        stat: (opts: any) => handle.stat(opts),
        read: async (...args: any[]) => {
          reads++
          fsSpy.beforeRead.get(key)?.(reads)
          const result = await handle.read(...args)
          fsSpy.bytesRead += result.bytesRead ?? 0
          return result
        },
        close: () => handle.close(),
        // Preserve any other FileHandle surface a future caller may inspect.
        [Symbol.asyncDispose]: () => handle.close(),
      }
    },
  }
})

const allow = async (raw: unknown) => { void raw }
const norm = (p: string) => resolve(p).toLowerCase()
const rel = (base: string, p: string) => relative(base, p).split(sep).join("/")

type Outcome = Record<string, unknown>
const cases: Record<string, Outcome> = {}
let base = ""

function resetSpy() {
  fsSpy.opened.length = 0
  fsSpy.bytesRead = 0
  fsSpy.beforeOpen.clear()
  fsSpy.afterOpen.clear()
  fsSpy.beforeRead.clear()
}

function openedUnder(dir: string) {
  return fsSpy.opened
    .filter((p) => {
      const r = relative(dir, p)
      return r === "" || (!r.startsWith("..") && !/^[a-zA-Z]:/.test(r))
    })
    .map((p) => rel(base, p))
    .sort()
}

function metadataAsks(asks: any[]) {
  return asks
    .filter((raw) => raw?.action === "external_directory" && (raw.purpose === "git-config" || raw.purpose === "git-ignore"))
    .map((raw) => `${raw.purpose}:${(raw.resources ?? []).join(",")}`)
    .sort()
}

function externalAsks(asks: any[]) {
  return asks.filter((raw) => raw?.action === "external_directory").map((raw) => `${raw.purpose}:${(raw.resources ?? []).join(",")}`)
}

function paths(result: any) {
  return (result?.output ?? []).map((item: any) => item?.entry?.path ?? item?.path ?? item?.entry).sort()
}

function compact(result: any) {
  if (!result) return undefined
  const m = result.metadata ?? {}
  return {
    matches: m.matches,
    count: m.count,
    complete: m.complete,
    status: m.status,
    reason: m.reason,
    visited: m.visited,
    read: m.read,
    scanned: m.scanned,
    skipped: m.skipped,
    duplicates: m.duplicates,
    binary: m.binary,
    external: m.external,
  }
}

async function probe(
  name: string,
  run: (asks: any[]) => Promise<unknown>,
  options: { setup?: () => void; extra?: () => Record<string, unknown> } = {},
) {
  resetSpy()
  options.setup?.()
  const asks: any[] = []
  try {
    const result: any = await run(asks)
    cases[name] = {
      ok: true,
      paths: paths(result),
      metadata: compact(result),
      metadataAsks: metadataAsks(asks),
      externalAsks: externalAsks(asks),
      opened: openedUnder(base),
      bytesRead: fsSpy.bytesRead,
      ...(options.extra?.() ?? {}),
    }
  } catch (error: any) {
    cases[name] = {
      ok: false,
      message: error?.message,
      errorKind: error?.kind,
      metadata: compact(error?.result),
      metadataAsks: metadataAsks(asks),
      externalAsks: externalAsks(asks),
      opened: openedUnder(base),
      bytesRead: fsSpy.bytesRead,
      ...(options.extra?.() ?? {}),
    }
  }
}

it("collects walk/ignore/link/read/dedupe observations", async () => {
  base = mkdtempSync(join(tmpdir(), "forge-walk-probe-"))
  const makeHome = (name: string) => {
    const home = join(base, name)
    mkdirSync(home, { recursive: true })
    vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", home)
    vi.stubEnv("HOME", home)
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"))
    return home
  }

  try {
    // ---------------------------------------------------------------
    // 2.2 — glob ∩ ignore, nested repo, hidden, negation, metadata asks
    // ---------------------------------------------------------------
    {
      const home = makeHome("home-ignore")
      const root = join(base, "ignore-project")
      mkdirSync(join(root, ".git"), { recursive: true })
      mkdirSync(join(root, "nested", ".hiddendir"), { recursive: true })
      mkdirSync(join(root, "ignored-dir"), { recursive: true })
      writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded\n")
      writeFileSync(join(home, "excluded"), "global.txt\n")
      writeFileSync(join(root, ".gitignore"), "*.tmp\nignored-dir/\n")
      writeFileSync(join(root, "nested", ".ignore"), "!keep.tmp\n")
      for (const p of [
        "global.txt", "skip.tmp", "visible.ts", ".hidden-root.ts", "ignored-dir/hit.ts",
        "nested/global.txt", "nested/skip.tmp", "nested/keep.tmp", "nested/visible.ts",
        "nested/other.md", "nested/.hidden.txt", "nested/.hiddendir/.hidden.ts",
      ]) writeFileSync(join(root, p), "token\n")
      for (const engine of ["auto", "builtin-js"] as const) {
        for (const [label, input] of [
          ["no-glob", { pattern: "token" }],
          ["all-glob", { pattern: "token", include: "**/*" }],
          ["narrow-tmp", { pattern: "token", include: "**/*.tmp" }],
          ["narrow-ts", { pattern: "token", include: "**/*.ts" }],
          ["hidden-false", { pattern: "token", include: "**/*", hidden: false }],
        ] as const) {
          await probe(`ignore:${engine}:${label}`, (asks) =>
            runForgeSearch("grep", { ...input }, root, "walk", async (raw) => { asks.push(raw) }, undefined, { engine }),
          )
        }
        await probe(`ignore:${engine}:find-all`, (asks) =>
          runForgeSearch("glob", { pattern: "*" }, root, "walk", async (raw) => { asks.push(raw) }, undefined, { engine }),
        )
      }
    }

    // Nested repo: global excludes only inside nestedrepo (no repo marker above root).
    {
      const home = makeHome("home-nested")
      const root = join(base, "nested-project")
      mkdirSync(join(root, "nestedrepo", "sub"), { recursive: true })
      mkdirSync(join(root, "nestedrepo", ".git"), { recursive: true })
      writeFileSync(join(home, ".gitconfig"), "[core]\nexcludesfile = ~/excluded\n")
      writeFileSync(join(home, "excluded"), "global.txt\n")
      writeFileSync(join(root, "nestedrepo", ".gitignore"), "skip.log\n")
      for (const p of [
        "global.txt", "outer.txt",
        "nestedrepo/global.txt", "nestedrepo/kept.txt", "nestedrepo/skip.log", "nestedrepo/kept.log",
        "nestedrepo/sub/global.txt", "nestedrepo/sub/kept2.txt",
      ]) writeFileSync(join(root, p), "token\n")
      for (const engine of ["auto", "builtin-js"] as const) {
        for (const [label, input] of [
          ["no-glob", { pattern: "token" }],
          ["all-glob", { pattern: "token", include: "**/*" }],
        ] as const) {
          await probe(`nested:${engine}:${label}`, (asks) =>
            runForgeSearch("grep", { ...input }, root, "walk", async (raw) => { asks.push(raw) }, undefined, { engine }),
          )
        }
        await probe(`nested:${engine}:find`, (asks) =>
          runForgeSearch("glob", { pattern: "*" }, root, "walk", async (raw) => { asks.push(raw) }, undefined, { engine }),
        )
      }
    }

    // ---------------------------------------------------------------
    // 2.3 — explicit link root, parent link segment, follow:true
    // ---------------------------------------------------------------
    {
      makeHome("home-links")
      const root = join(base, "link-project")
      const outside = join(base, "outside")
      mkdirSync(join(outside, "sub"), { recursive: true })
      mkdirSync(root, { recursive: true })
      writeFileSync(join(outside, "secret.txt"), "needle\n")
      writeFileSync(join(outside, "sub", "deep.txt"), "needle\n")
      symlinkSync(outside, join(root, "link"), "junction")
      for (const kind of ["grep", "glob"] as const) {
        for (const engine of ["auto", "builtin-js"] as const) {
          const input = (path: string, follow: boolean) =>
            kind === "grep"
              ? { pattern: "needle", path, follow }
              : { pattern: "*", path, follow }
          for (const [label, path, follow] of [
            ["explicit-link-root-nofollow", "link", false],
            ["parent-link-segment-nofollow", join("link", "sub"), false],
            ["explicit-link-file-nofollow", join("link", "secret.txt"), false],
            ["explicit-link-root-follow", "link", true],
            ["parent-link-segment-follow", join("link", "sub"), true],
          ] as const) {
            await probe(`link:${kind}:${engine}:${label}`, (asks) =>
              runForgeSearch(kind, input(path, follow), root, "walk", async (raw) => { asks.push(raw) }),
              { extra: () => ({ openedOutsideSecret: fsSpy.opened.some((p) => norm(p) === norm(join(outside, "secret.txt"))) }) },
            )
          }
        }
      }
    }

    // ---------------------------------------------------------------
    // 2.3 — dedupe (hard links/aliases/cycles) and pre-read replacement
    // ---------------------------------------------------------------
    {
      makeHome("home-dedupe")
      const root = join(base, "dedupe-project")
      mkdirSync(join(root, "sub"), { recursive: true })
      writeFileSync(join(root, "orig.txt"), "needle original\n")
      linkSync(join(root, "orig.txt"), join(root, "hard.txt"))
      let fileSymlink = false
      try {
        symlinkSync(join(root, "orig.txt"), join(root, "sym.txt"), "file")
        fileSymlink = true
      } catch { /* Windows may require privileges for file symlinks */ }
      await probe("dedupe:grep", (asks) =>
        runForgeSearch("grep", { pattern: "needle" }, root, "walk", async (raw) => { asks.push(raw) }),
        { extra: () => ({ fileSymlink }) },
      )
      await probe("dedupe:glob", (asks) =>
        runForgeSearch("glob", { pattern: "*" }, root, "walk", async (raw) => { asks.push(raw) }),
        { extra: () => ({ fileSymlink }) },
      )
    }

    {
      makeHome("home-cycle")
      const root = join(base, "cycle-project")
      mkdirSync(join(root, "sub"), { recursive: true })
      writeFileSync(join(root, "sub", "file.txt"), "needle\n")
      symlinkSync(root, join(root, "loop"), "junction")
      await probe("cycle:grep-follow", (asks) =>
        runForgeSearch("grep", { pattern: "needle", follow: true }, root, "walk", async (raw) => { asks.push(raw) }),
      )
      await probe("cycle:glob-follow", (asks) =>
        runForgeSearch("glob", { pattern: "*", follow: true }, root, "walk", async (raw) => { asks.push(raw) }),
      )
    }

    {
      makeHome("home-alias")
      const root = join(base, "alias-project")
      mkdirSync(join(root, "sub"), { recursive: true })
      writeFileSync(join(root, "sub", "file.txt"), "needle\n")
      symlinkSync(join(root, "sub"), join(root, "alias"), "junction")
      await probe("alias:grep-follow", (asks) =>
        runForgeSearch("grep", { pattern: "needle", follow: true }, root, "walk", async (raw) => { asks.push(raw) }),
      )
      await probe("alias:glob-follow", (asks) =>
        runForgeSearch("glob", { pattern: "*", follow: true }, root, "walk", async (raw) => { asks.push(raw) }),
      )
    }

    {
      makeHome("home-replace")
      const root = join(base, "replace-project")
      mkdirSync(root, { recursive: true })
      const target = join(root, "target.txt"), other = join(root, "other.txt")
      writeFileSync(target, "needle original\n")
      writeFileSync(other, "needle other\n")
      let beforeSwap = 0
      await probe("replace:before-open", async (asks) =>
        runForgeSearch("grep", { pattern: "needle" }, root, "walk", async (raw) => { asks.push(raw) }),
      {
        setup: () => fsSpy.beforeOpen.set(norm(target), (count) => {
          if (beforeSwap++) return
          renameSync(target, target + ".old")
          writeFileSync(target, "needle replaced\n")
        }),
        extra: () => ({ swapCount: beforeSwap }),
      })

      writeFileSync(target, "needle original\n")
      let afterSwap = 0
      let afterSwapError: string | undefined
      await probe("replace:after-open-junction", async (asks) =>
        runForgeSearch("grep", { pattern: "needle" }, root, "walk", async (raw) => { asks.push(raw) }),
      {
        setup: () => fsSpy.afterOpen.set(norm(target), () => {
          if (afterSwap++) return
          try {
            unlinkSync(target)
            symlinkSync(root, target, "junction")
          } catch (error) {
            afterSwapError = String((error as Error)?.message ?? error)
          }
        }),
        extra: () => ({ swapCount: afterSwap, swapError: afterSwapError }),
      })
    }
  } finally {
    vi.unstubAllEnvs()
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
    const out = process.env.WALK_PROBE_OUT
    if (out) {
      const { writeFileSync: write } = await import("node:fs")
      write(out, JSON.stringify({ at: new Date().toISOString(), base, cases }, null, 2))
    }
  }
  expect(Object.keys(cases).length).toBeGreaterThan(0)
})
