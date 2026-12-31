// Verification executors for the forge goal harness.
//
// Two kinds of checks, both executed BY THE PLUGIN on the host (never by the
// model's own bash): shell commands (spawned with the worktree as cwd and a
// per-command timeout) and file contracts (re-read from disk inside the
// project boundary, literal substring assertion). No @opencode-ai imports;
// the shell runner is injectable so tests drive fake outcomes determinately.

import { spawn } from "node:child_process"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { killTree, shellSpawn } from "./proc.js"
export const DEFAULT_TIMEOUT_SEC = 120
export const MAX_TIMEOUT_SEC = 600
export type CheckItem =
  | { kind: "shell"; cmd: string; timeoutSec?: number }
  | { kind: "contains"; file: string; text: string }

export type CheckOutcome = {
  index: number
  kind: "shell" | "contains"
  label: string
  ok: boolean
  detail: string
  durationMs: number
  // Internal comparison only; never included in formatted output or check logs.
  comparable?: string
}

export type ShellRunner = (
  cmd: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<{ code: number | null; output: string; timedOut: boolean; aborted?: boolean; spawnError?: string }>

export const OUTPUT_LIMIT = 2048

// Real shell execution for the Plan/Goal completion gates: configured
// interpreter (PowerShell fallback on Windows, login-shell fallback on
// POSIX), stdout+stderr merged and truncated, hard kill on
// timeout. On Windows the kill escalates to `taskkill /F /T` (the direct
// child is the interpreter wrapper; the command runs as a grand-child); on
// POSIX the child is spawned detached so the whole process group can be
// signalled.
export const defaultShellRunner: ShellRunner = (cmd, opts) => runProcess(() => shellSpawn(spawn, cmd, { cwd: opts.cwd }), opts)

const runProcess = (start: () => import("node:child_process").ChildProcess, opts: Parameters<ShellRunner>[1]): ReturnType<ShellRunner> =>
  new Promise((resolveRun) => {
    if (opts.signal?.aborted) { resolveRun({ code: null, output: "", timedOut: false, aborted: true }); return }
    let child
    try {
      child = start()
    } catch (err) {
      resolveRun({ code: null, output: "", timedOut: false, spawnError: String(err) })
      return
    }
    let output = ""
    let timedOut = false
    let settled = false
    let aborted = false
    const onAbort = () => { aborted = true; killTree(child); settle({ code: null, output, timedOut: false, aborted: true }) }
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    let grace: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      timedOut = true
      // A late close (or an inherited pipe) is not proof that the tree stopped.
      // Allow taskkill to release the working directory, but bound the wait for inherited pipes.
      killTree(child)
      grace = setTimeout(() => settle({ code: null, output, timedOut: true }), 2000)
    }, opts.timeoutMs)
    const settle = (r: { code: number | null; output: string; timedOut: boolean; aborted?: boolean; spawnError?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      opts.signal?.removeEventListener("abort", onAbort)
      resolveRun(r)
    }
    child.stdout?.on("data", (d: Buffer) => {
      if (output.length < OUTPUT_LIMIT * 2 + 1) output += d.toString().slice(0, OUTPUT_LIMIT * 2 + 1 - output.length)
    })
    child.stderr?.on("data", (d: Buffer) => {
      if (output.length < OUTPUT_LIMIT * 2 + 1) output += d.toString().slice(0, OUTPUT_LIMIT * 2 + 1 - output.length)
    })
    child.on("error", (err) => settle({ code: null, output, timedOut, spawnError: err.message }))
    child.on("close", (code) => settle({ code, output, timedOut, aborted }))
    if (opts.signal?.aborted) onAbort()
  })

// Test seam: swap the shell runner (goal-mode tests inject fakes).
let shellRunner: ShellRunner = defaultShellRunner
export function setShellRunnerForTests(runner: ShellRunner | null): void {
  shellRunner = runner ?? defaultShellRunner
}

function truncateOutput(output: string): string {
  const flat = output.replace(/\r?\n/g, " ⏎ ").trim()
  return flat.length > OUTPUT_LIMIT ? `${flat.slice(0, OUTPUT_LIMIT)}…` : flat
}

// Path boundary: the resolved target must be the worktree itself or live
// under it — `..` escapes and absolute-path tricks are rejected.
function insideWorktree(worktree: string, file: string): boolean {
  const root = resolve(worktree)
  const abs = resolve(root, file)
  const rel = relative(root, abs)
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))
}

async function runShellItem(item: Extract<CheckItem, { kind: "shell" }>, index: number, worktree: string, signal?: AbortSignal, beforeShell?: () => void): Promise<CheckOutcome> {
  const requested = item.timeoutSec ?? DEFAULT_TIMEOUT_SEC
  const timeoutSec = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_TIMEOUT_SEC) : DEFAULT_TIMEOUT_SEC
  const started = Date.now()
  try { beforeShell?.() } catch (err) {
    return { index, kind: "shell", label: item.cmd, ok: false, detail: `refused: ${(err as Error).message}`, durationMs: Date.now() - started }
  }
  if (signal?.aborted) return { index, kind: "shell", label: item.cmd, ok: false, detail: "cancelled", durationMs: Date.now() - started }
  const r = await shellRunner(item.cmd, { cwd: worktree, timeoutMs: timeoutSec * 1000, signal })
  const durationMs = Date.now() - started
  if (r.aborted || signal?.aborted) return { index, kind: "shell", label: item.cmd, ok: false, detail: "cancelled; descendant termination is not confirmed", durationMs }
  if (r.spawnError) {
    return { index, kind: "shell", label: item.cmd, ok: false, detail: `spawn failed: ${r.spawnError}`, durationMs }
  }
  if (r.timedOut) {
    return { index, kind: "shell", label: item.cmd, ok: false, detail: `timed out after ${timeoutSec}s; descendant termination is not confirmed (partial output: ${truncateOutput(r.output) || "none"})`, durationMs }
  }
  const displayed = truncateOutput(r.output)
  return {
    index,
    kind: "shell",
    label: item.cmd,
    ok: r.code === 0,
    detail: `exit=${r.code} ${displayed}`.trim(),
    durationMs,
    comparable: Number.isInteger(r.code) && r.output.length <= OUTPUT_LIMIT && displayed.length <= OUTPUT_LIMIT
      ? JSON.stringify([r.code, r.output]) : undefined,
  }
}

function runContainsItem(item: Extract<CheckItem, { kind: "contains" }>, index: number, worktree: string): CheckOutcome {
  const started = Date.now()
  const label = `${item.file} :: ${item.text}`
  if (!insideWorktree(worktree, item.file)) {
    return { index, kind: "contains", label, ok: false, detail: "path escapes the workspace boundary", durationMs: Date.now() - started }
  }
  const abs = resolve(worktree, item.file)
  let content: string
  try {
    // File checks follow the same bounded, single-link regular-file rules as
    // scoped worker files: no symlink traversal, no hard-link aliasing, max 4 MiB.
    const normalizedRoot = realpathSync(worktree)
    const parts = relative(resolve(worktree), abs).split(sep).filter(Boolean)
    let current = normalizedRoot
    for (const part of parts) {
      if (part === "." ) continue
      if (part === "..") throw new Error("path escapes the workspace boundary")
      current = join(current, part)
      if (lstatSync(current).isSymbolicLink()) throw new Error("symlinks are not permitted in check paths")
    }
    if (!insideWorktree(normalizedRoot, realpathSync(current))) {
      return { index, kind: "contains", label, ok: false, detail: "resolved path escapes the workspace boundary", durationMs: Date.now() - started }
    }
    const before = lstatSync(current, { bigint: true })
    if (!before.isFile()) throw new Error("check target must be a regular file")
    if (before.nlink !== 1n) throw new Error("check target must be a single-link regular file")
    if (before.size > 4n * 1024n * 1024n) throw new Error("check target exceeds 4 MiB")
    const fd = openSync(current, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
      const opened = fstatSync(fd, { bigint: true })
      if (opened.size > 4n * 1024n * 1024n) throw new Error("check target exceeds 4 MiB")
      const buffer = Buffer.alloc(Number(opened.size) + 1)
      let length = 0, count: number
      while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += count
      if (length === buffer.length) throw new Error("check target changed during read")
      const after = lstatSync(current, { bigint: true })
      if (opened.dev !== before.dev || opened.ino !== before.ino || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n || after.isSymbolicLink()) throw new Error("check target changed during read")
      content = buffer.subarray(0, length).toString("utf8")
    } finally { closeSync(fd) }
  } catch (err) {
    return { index, kind: "contains", label, ok: false, detail: `cannot read file: ${(err as Error).message}`, durationMs: Date.now() - started }
  }
  const ok = content.includes(item.text)
  return {
    index,
    kind: "contains",
    label,
    ok,
    detail: ok ? `found in ${item.file} (${content.length} chars)` : `required text not found in ${item.file} (${content.length} chars)`,
    durationMs: Date.now() - started,
    comparable: JSON.stringify([ok, content.length]),
  }
}

export async function runCheck(item: CheckItem, worktree: string, signal?: AbortSignal, beforeShell?: () => void): Promise<CheckOutcome> {
  if (signal?.aborted) return { index: 1, kind: item.kind, label: item.kind === "shell" ? item.cmd : item.file, ok: false, detail: "cancelled", durationMs: 0 }
  return item.kind === "shell" ? runShellItem(item, 1, worktree, signal, beforeShell) : runContainsItem(item, 1, worktree)
}

export async function runChecks(checks: CheckItem[], worktree: string, signal?: AbortSignal, beforeShell?: () => void): Promise<CheckOutcome[]> {
  const outcomes: CheckOutcome[] = []
  for (let i = 0; i < checks.length; i++) {
    const item = checks[i]
    const result = await runCheck(item, worktree, signal, beforeShell)
    outcomes.push({ ...result, index: i + 1 })
    if (signal?.aborted) break
  }
  return outcomes
}

export function outcomesAllOk(outcomes: CheckOutcome[]): boolean {
  return outcomes.every((o) => o.ok)
}

export function formatOutcomes(outcomes: CheckOutcome[]): string {
  return outcomes.map((o) => `#${o.index} [${o.ok ? "PASS" : "FAIL"}] (${o.kind}) ${o.label}\n    ${o.detail}`).join("\n")
}

// Reviewed argv only; never serialize arguments through a shell or expose raw output.
export async function runFixedEntry(entry: string, args: string[], cwd: string, signal: AbortSignal, beforeShell: () => number) {
  const timeoutMs = Math.min(beforeShell(), MAX_TIMEOUT_SEC * 1000)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || signal.aborted) throw new Error("check disabled or out of time")
  const start = Date.now()
  const r = await runProcess(() => spawn(entry, args, {
    cwd, shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
  }), { cwd, signal, timeoutMs })
  const durationMs = Date.now() - start
  const status = r.aborted || signal.aborted ? "cancelled" : r.timedOut || durationMs >= timeoutMs ? "timeout"
    : r.spawnError || r.code === null || durationMs < 0 ? "unknown" : "exit"
  return { code: r.code, status, durationMs, stopped: status === "exit",
    summary: r.output.length > OUTPUT_LIMIT ? "[redacted, truncated]" : r.output ? "[redacted]" : "" }
}
