import { describe, it, expect } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCheck } from "../src/forge/tools/run-check.js"
import { resetShellMemo } from "../src/forge/tools/shell-select.js"

describe("Forge bounded checks", () => {
  it("checks a local file and rejects escaping paths", async () => {
    const root = mkdtempSync(join(tmpdir(), "forge-check-"))
    try {
      writeFileSync(join(root, "file.txt"), "hello")
      expect((await runCheck({ kind: "contains", file: "file.txt", text: "hello" }, root)).ok).toBe(true)
      expect((await runCheck({ kind: "contains", file: "../outside", text: "x" }, root)).ok).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it("reports a real timeout without claiming descendants stopped", async () => {
    const result = await runCheck({ kind: "shell", cmd: `${process.platform === "win32" ? "& " : ""}"${process.execPath}" -e "setTimeout(()=>{},5000)"`, timeoutSec: 0.2 }, process.cwd())
    expect(result.ok).toBe(false)
    expect(result.detail).toContain("timed out")
    expect(result.detail).toContain("not confirmed")
    expect(result.durationMs).toBeLessThan(5000)
  }, 15000)
  it("reports nonzero exit and caps large diagnostics", async () => {
    const result = await runCheck({ kind: "shell", cmd: `${process.platform === "win32" ? "& " : ""}"${process.execPath}" -e "process.stdout.write('x'.repeat(1000000));process.exitCode=7"` }, process.cwd())
    expect(result.ok).toBe(false)
    expect(result.detail).toContain("exit=7")
    expect(result.detail.length).toBeLessThan(2100)
    expect(result.comparable).toBeUndefined()
  }, 15000)
  it("reports an unavailable interpreter as a spawn failure", async () => {
    if (process.platform !== "win32") return
    const originalPath = process.env.PATH, originalComspec = process.env.COMSPEC
    const root = mkdtempSync(join(tmpdir(), "forge-no-shell-"))
    try {
      process.env.PATH = root
      process.env.COMSPEC = join(root, "missing-cmd.exe")
      resetShellMemo()
      const result = await runCheck({ kind: "shell", cmd: "anything", timeoutSec: 1 }, root)
      expect(result.ok).toBe(false)
      expect(result.detail).toMatch(/spawn failed.*ENOENT/i)
    } finally {
      process.env.PATH = originalPath
      if (originalComspec === undefined) delete process.env.COMSPEC
      else process.env.COMSPEC = originalComspec
      resetShellMemo()
      rmSync(root, { recursive: true, force: true })
    }
  }, 15000)
  it("cancels a running shell without claiming descendant termination", async () => {
    const controller = new AbortController()
    const cmd = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" -e "setTimeout(()=>{},10000)"`
    const pending = runCheck({ kind: "shell", cmd, timeoutSec: 10 }, process.cwd(), controller.signal)
    setTimeout(() => controller.abort(), 500)
    const result = await pending
    expect(result.ok).toBe(false)
    expect(result.detail).toContain("cancelled")
    expect(result.detail).toContain("not confirmed")
  }, 15000)
  it("rejects cancellation before spawning", async () => {
    const controller = new AbortController()
    controller.abort()
    expect((await runCheck({ kind: "shell", cmd: "anything" }, process.cwd(), controller.signal)).detail).toContain("cancelled")
  })
})
