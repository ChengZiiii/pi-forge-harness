import { expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { spawnSync } from "node:child_process"
import { runForgeSearch } from "../src/forge/tools/index.js"
import { NativeSearchProcess } from "../src/forge/tools/search-native.js"

const opened = vi.hoisted(() => [] as string[])
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>()
  return { ...fs, open: (...args: Parameters<typeof fs.open>) => {
    opened.push(String(args[0]))
    return fs.open(...args)
  } }
})

it("observes path argv and zero host opens against independent rg grep and find sets", async () => {
  const home = mkdtempSync(join(tmpdir(), "forge-native-"))
  const root = join(home, "space 树")
  mkdirSync(root)
  for (const key of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME"]) vi.stubEnv(key, home)
  const launch = vi.spyOn(NativeSearchProcess.prototype, "launch")
  try {
    for (let i = 0; i < 500; i++) writeFileSync(join(root, `file ${i}.txt`), i % 101 ? "plain" : "中\nneedle")
    opened.length = 0
    const grep = await runForgeSearch("grep", { pattern: "needle" }, root, "grep", async () => {})
    const find = await runForgeSearch("glob", { pattern: "*.txt", limit: 600 }, root, "find", async () => {})
    expect(launch).toHaveBeenCalledTimes(2)
    const [[rg, match], [, files]] = launch.mock.calls
    expect(match).toContain("--json")
    expect(files).toContain("--files")
    for (const args of [match, files]) {
      expect(args.slice(-2)).toEqual(["--", root])
      expect(args).not.toContain("-")
      expect(args).not.toContain("--follow")
    }
    const direct = (args: string[]) => {
      const result = spawnSync(rg, ["--no-config", "--hidden", ...args, "--", root], { encoding: "utf8" })
      expect(result.status).toBe(0)
      return result.stdout.trim().split(/\r?\n/).map(path => relative(root, path)).sort()
    }
    expect(grep.output.map((item: any) => item.entry.path)).toEqual(direct(["--files-with-matches", "-e", "needle"]))
    expect(find.output.map((item: any) => item.path)).toEqual(direct(["--files", "--no-ignore"]))
    expect(opened.filter(file => file.startsWith(root))).toEqual([])
    for (const result of [grep, find]) {
      expect(result.metadata).toMatchObject({ complete: true, read: 0, native: true, scanned: 500, fastPathStats: { readFiles: 0 } })
      expect(result.metadata.fallbackReason).toBeUndefined()
    }
  } finally {
    launch.mockRestore()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}, 30000)
