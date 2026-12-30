import { describe, it, expect, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { registerForgeTools, runForgeSearch } from "../src/forge/tools/index.js"
import { resolveRgBinaryAsync } from "../src/forge/tools/search-core.js"

const allow = async () => {}
describe("Pi Forge search", () => {
  it("registers actual Pi grep and find definitions", () => {
    const tools: any[] = []
    registerForgeTools({ registerTool: (t: unknown) => tools.push(t) } as any)
    expect(tools.map(t => t.name)).toEqual(["grep", "find"])
    expect(tools.every(t => typeof t.execute === "function")).toBe(true)
  })
  for (const engine of ["auto", "builtin-js"] as const) {
    it(`${engine} respects selected root, hidden toggle, and real-target deduplication`, async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-matrix-"))
      try {
        mkdirSync(join(root, "selected"))
        writeFileSync(join(root, "outside.txt"), "needle")
        writeFileSync(join(root, "selected", "visible.txt"), "needle")
        writeFileSync(join(root, "selected", ".hidden.txt"), "needle")
        symlinkSync(join(root, "selected"), join(root, "alias"), "junction")
        const search = (kind: "grep" | "glob", args: any) => runForgeSearch(kind, args, root, "matrix", allow, undefined, { engine })
        const selected = await search("grep", { pattern: "needle", path: "selected" })
        expect(selected.content).toContain("visible.txt")
        expect(selected.content).not.toContain("outside.txt")
        const hiddenOff = await search("glob", { pattern: "*", hidden: false })
        expect(hiddenOff.content).not.toContain(".hidden.txt")
        const all = await search("grep", { pattern: "needle" })
        expect((all.output as unknown[]).length).toBe(3)
      } finally { rmSync(root, { recursive: true, force: true }) }
    }, 30000)
    it(`${engine} searches hidden files and authorizes external links`, async () => {
      if (engine === "auto") expect((await resolveRgBinaryAsync()).ok).toBe(true)
      const root = mkdtempSync(join(tmpdir(), "forge-search-"))
      const outside = mkdtempSync(join(tmpdir(), "forge-external-"))
      try {
        writeFileSync(join(root, ".hidden"), "needle")
        writeFileSync(join(outside, "secret.txt"), "needle")
        symlinkSync(outside, join(root, "external"), "junction")
        let asks = 0
        const assert = async (raw: any) => { if (raw.action === "external_directory") asks++ }
        const result = await runForgeSearch("grep", { pattern: "needle" }, root, "test", assert, undefined, { engine })
        expect(result.content).toContain(".hidden")
        expect(result.content).toContain("secret.txt")
        expect(asks).toBeGreaterThan(0)
        expect(result.content).toContain(engine === "auto" ? "ripgrep" : "builtin-js")
        await expect(runForgeSearch("grep", { pattern: "needle" }, root, "test", async (raw: any) => { if (raw.action === "external_directory") throw new Error("DENIED") }, undefined, { engine })).rejects.toThrow("DENIED")
        const found = await runForgeSearch("glob", { pattern: "*", follow: false }, root, "test", allow, undefined, { engine })
        expect(found.content).toContain(".hidden")
        expect(found.content).not.toContain("secret.txt")
      } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
    }, 30000)
  }
  for (const engine of ["auto", "builtin-js"] as const) {
    it(`${engine} refuses an external target replaced during approval`, async () => {
      const root = mkdtempSync(join(tmpdir(), "forge-replace-root-"))
      const safe = mkdtempSync(join(tmpdir(), "forge-replace-safe-"))
      const denied = mkdtempSync(join(tmpdir(), "forge-replace-denied-"))
      try {
        writeFileSync(join(safe, "safe.txt"), "needle safe-approved\n")
        writeFileSync(join(denied, "secret.txt"), "needle denied-secret\n")
        const external = join(root, "external")
        symlinkSync(safe, external, "junction")
        let replaced = false
        const assert = async (raw: any) => {
          if (raw.action !== "external_directory" || replaced || !JSON.stringify(raw.resources).includes("forge-replace-safe-")) return
          replaced = true
          unlinkSync(external)
          symlinkSync(denied, external, "junction")
        }
        const grep = await runForgeSearch("grep", { pattern: "needle", path: "external" }, root, "replace-grep", assert, undefined, { engine })
        expect(replaced).toBe(true)
        expect(grep.content).not.toContain("denied-secret")
        expect(grep.content).not.toContain("secret.txt")
        unlinkSync(external); symlinkSync(safe, external, "junction")
        let globReplaced = false
        const glob = await runForgeSearch("glob", { pattern: "*", path: "external" }, root, "replace-glob", async (raw: any) => {
          if (raw.action !== "external_directory" || globReplaced || !JSON.stringify(raw.resources).includes("forge-replace-safe-")) return
          globReplaced = true
          unlinkSync(external)
          symlinkSync(denied, external, "junction")
        }, undefined, { engine })
        expect(globReplaced).toBe(true)
        expect(glob.content).not.toContain("secret.txt")
      } finally {
        rmSync(root, { recursive: true, force: true }); rmSync(safe, { recursive: true, force: true }); rmSync(denied, { recursive: true, force: true })
      }
    }, 30000)
  }
  it("executes registered Pi tools and fails closed without a UI", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-search-"))
    const outside = mkdtempSync(join(tmpdir(), "forge-external-"))
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, ".isolated-pi"))
    try {
      writeFileSync(join(outside, "secret.txt"), "needle")
      symlinkSync(outside, join(root, "external"), "junction")
      const tools: any[] = []
      registerForgeTools({ registerTool: (t: unknown) => tools.push(t) } as any)
      const ctx = { cwd: root, sessionManager: { getSessionId: () => root }, hasUI: false, ui: {} }
      const denied = await tools[0].execute("call", { pattern: "needle" }, undefined, undefined, ctx)
      expect(denied).toMatchObject({ isError: true, details: { status: "failed", complete: false } })
      expect(denied.content[0].text).toContain("External search denied")
      const prompts: string[] = []
      ctx.hasUI = true
      ctx.ui = { confirm: async (_title: string, text: string) => { prompts.push(text); return true } }
      const result = await tools[0].execute("call", { pattern: "needle" }, undefined, undefined, ctx)
      expect(result.content[0].text).toContain("secret.txt")
      expect(prompts.some(p => p.includes("external"))).toBe(true)
    } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
  })
  it("reports invalid patterns as errors in both engines", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-search-"))
    try {
      writeFileSync(join(root, "file.txt"), "needle")
      for (const engine of ["auto", "builtin-js"] as const) {
        await expect(runForgeSearch("grep", { pattern: "(" }, root, "invalid", allow, undefined, { engine })).rejects.toThrow()
      }
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it("times out while authorization is pending", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-search-"))
    const outside = mkdtempSync(join(tmpdir(), "forge-external-"))
    try {
      symlinkSync(outside, join(root, "external"), "junction")
      const pending = runForgeSearch("glob", { pattern: "*" }, root, "test", async (raw: any) => { if (raw.action === "external_directory") await new Promise(() => {}) }, undefined, { timeoutMs: 100 })
      await expect(pending).rejects.toMatchObject({ kind: "timed_out" })
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
  })
  it("cancels while external authorization is pending", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-search-"))
    const outside = mkdtempSync(join(tmpdir(), "forge-external-"))
    try {
      symlinkSync(outside, join(root, "external"), "junction")
      const controller = new AbortController()
      const pending = runForgeSearch("glob", { pattern: "*" }, root, "test", async (raw: any) => { if (raw.action === "external_directory") { controller.abort(); await new Promise(() => {}) } }, controller.signal)
      await expect(pending).rejects.toMatchObject({ kind: "aborted" })
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
  })
})

describe("P2-A search coverage switch and bounds", () => {
  it("skips registration when PI_FORGE_SEARCH_ENABLED=0 and restores when unset", () => {
    const old = process.env.PI_FORGE_SEARCH_ENABLED
    try {
      process.env.PI_FORGE_SEARCH_ENABLED = "0"
      const disabled: any[] = []
      registerForgeTools({ registerTool: (t: unknown) => disabled.push(t) } as any)
      expect(disabled).toHaveLength(0)
      delete process.env.PI_FORGE_SEARCH_ENABLED
      const enabled: any[] = []
      registerForgeTools({ registerTool: (t: unknown) => enabled.push(t) } as any)
      expect(enabled.map(t => t.name)).toEqual(["grep", "find"])
    } finally {
      if (old === undefined) delete process.env.PI_FORGE_SEARCH_ENABLED
      else process.env.PI_FORGE_SEARCH_ENABLED = old
    }
  })

  it("honors hidden=false for grep as well as glob", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-hidden-"))
    try {
      writeFileSync(join(root, "visible"), "needle")
      writeFileSync(join(root, ".hidden"), "needle")
      const off = await runForgeSearch("grep", { pattern: "needle", hidden: false }, root, "test", allow, undefined, { engine: "builtin-js" })
      expect(off.content).toContain("visible")
      expect(off.content).not.toContain(".hidden")
      const on = await runForgeSearch("grep", { pattern: "needle", hidden: true }, root, "test", allow, undefined, { engine: "builtin-js" })
      expect(on.content).toContain(".hidden")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("returns adjacent context with exact line numbers while accepting zero", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-context-"))
    try {
      writeFileSync(join(root, "a.txt"), "before\nneedle\nafter")
      const contextual = await runForgeSearch("grep", { pattern: "needle", context: 2 }, root, "test", allow, undefined, { engine: "builtin-js" })
      expect(contextual.output).toMatchObject([{ line: 2, context: [{ line: 1, text: "before" }, { line: 3, text: "after" }] }])
      const zero = await runForgeSearch("grep", { pattern: "needle", context: 0 }, root, "test", allow, undefined, { engine: "builtin-js" })
      expect(zero.content).toContain("a.txt")
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("caps result count and total output bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-bounds-"))
    try {
      const line = "needle " + "x".repeat(1500)
      writeFileSync(join(root, "dense.txt"), Array.from({ length: 300 }, () => line).join("\n"))
      const result = await runForgeSearch("grep", { pattern: "needle", limit: 100000 }, root, "test", allow, undefined, { engine: "builtin-js" })
      expect(result.content.length).toBeLessThanOrEqual(256 * 1024)
      expect(result.content).toContain("output byte limit reached")
      expect(result.metadata.truncated).toBe(true)
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 30000)
})
