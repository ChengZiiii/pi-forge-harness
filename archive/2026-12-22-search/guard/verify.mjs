// guard/verify.mjs — independent black-box guard driver for
// accelerate-native-project-search tasks 2.3 / 2.5.
//
// Usage:
//   PI_FORGE_DIST=<dist/index.js | dist/forge/tools/index.js | dist dir> \
//     node archive/2026-12-22-search/guard/verify.mjs [--out <json>]
//
// The driver only reads the product dist through its public runForgeSearch
// export (+ optional search-pool slot inspection). It never writes product,
// global config, or Git state. Synthetic trees and logs live under the OS temp
// directory and are cleaned up by default.
//
// Coverage:
//  * Windows exclusive-handle canary positive/negative controls
//  * fs.promises open/read/opendir instrumentation across main + worker threads
//  * real rg argv / stdin capture
//  * follow:false linked root/parent/file rejection + follow:true authorization
//  * hard-link dedup (read count + result count + stdin content)
//  * empty-output rg stall (fake rg) timeout/cleanup/slots
//  * queue timeout (zero start) + pre-abort cancellation
//  * slow-read disk injection, cancellation settle bound, late-read detection
//  * dense early stop (10k files, grep limit 5 / find limit 5)
//  * fault injection: locked canary mid-scan + fake rg fail-fast, no replay
//  * authorization wait timeout + late resolution does not read external target
//  * PI_FORGE_SEARCH_FAST=0 fallback mode (separate process, import-time env)
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, linkSync, writeFileSync } from "node:fs"
import fsPromises from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../..")
const instrumentPath = path.join(here, "instrument.mjs")
const args = process.argv.slice(2)
const argValue = name => {
  const i = args.indexOf(name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined
}
const hasFlag = name => args.includes(name)

const now = () => performance.timeOrigin + performance.now()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex")

function resolveDist(input) {
  let p = path.resolve(input)
  if (existsSync(p) && statSync(p).isDirectory()) {
    const nested = path.join(p, "forge", "tools", "index.js")
    if (existsSync(nested)) return { input: p, entry: nested, toolsDir: path.dirname(nested), distRoot: path.resolve(path.dirname(nested), "../..") }
    const rootIndex = path.join(p, "index.js")
    if (existsSync(rootIndex)) p = rootIndex
  }
  if (!existsSync(p)) throw new Error(`PI_FORGE_DIST not found: ${input}`)
  if (statSync(p).isDirectory()) throw new Error(`PI_FORGE_DIST directory has no search entry: ${input}`)
  const dir = path.dirname(p)
  const nested = path.join(dir, "forge", "tools", "index.js")
  if (path.basename(p).toLowerCase() === "index.js" && existsSync(nested) && path.resolve(nested) !== path.resolve(p)) {
    return { input: p, entry: nested, toolsDir: path.dirname(nested), distRoot: path.resolve(path.dirname(nested), "../..") }
  }
  if (existsSync(path.join(dir, "search-pool.js"))) {
    return { input: p, entry: p, toolsDir: dir, distRoot: path.resolve(dir, "../..") }
  }
  return { input: p, entry: p, toolsDir: dir, distRoot: path.resolve(dir, "..") }
}

function distHashes(dist) {
  const files = {}
  const add = (key, file) => { if (file && existsSync(file)) files[key] = sha256(file) }
  add("entry", dist.entry)
  for (const name of ["index.js", "search-authorized.js", "search-session.js", "search-results.js", "search-pool.js", "search-engine.js", "search-worker.js", "search-fast.js", "search-win-read.js"]) {
    add(`forge/tools/${name}`, path.join(dist.toolsDir, name))
  }
  add("dist/index.js", path.join(dist.distRoot, "index.js"))
  return files
}

function distLabels(dist) {
  const labels = []
  const snapshot = path.join(repoRoot, "archive", "2026-12-22-search", "semantics", "candidate-638b4bd-dist", "forge", "tools", "index.js")
  const snapAuth = path.join(repoRoot, "archive", "2026-12-22-search", "semantics", "candidate-638b4bd-dist", "forge", "tools", "search-authorized.js")
  if (existsSync(snapshot) && existsSync(snapAuth) && existsSync(dist.entry)) {
    const entryFile = path.join(dist.toolsDir, "index.js")
    const authFile = path.join(dist.toolsDir, "search-authorized.js")
    if (existsSync(entryFile) && existsSync(authFile) &&
      sha256(entryFile) === sha256(snapshot) && sha256(authFile) === sha256(snapAuth)) {
      labels.push("candidate-638b4bd-dist (second-item candidate snapshot; not formal 0.5.0)")
    }
  }
  return labels
}

// ===========================================================================
// Parent: run each mode in a fresh process (import-time env isolation), merge.
// ===========================================================================
if (!process.env.PI_FORGE_GUARD_PRELOADED) {
  const input = process.env.PI_FORGE_DIST || argValue("--dist") || path.join(repoRoot, "dist", "forge", "tools", "index.js")
  const dist = resolveDist(input)
  const hashes = distHashes(dist)
  const labels = distLabels(dist)
  const entrySha = hashes.entry || "unknown"
  const outPath = path.resolve(argValue("--out") || path.join(here, `results-${entrySha.slice(0, 8)}.json`))
  const suiteRoot = mkdtempSync(path.join(tmpdir(), "pi-forge-search-guard-"))
  const sharedDir = path.join(suiteRoot, "shared")
  mkdirSync(sharedDir, { recursive: true })
  const modes = [
    { id: "default", env: {} },
    { id: "fast-off", env: { PI_FORGE_SEARCH_FAST: "0" } },
  ]
  const partials = {}
  let crash = null
  try {
    for (const mode of modes) {
      const logDir = path.join(suiteRoot, `logs-${mode.id}`)
      const workDir = path.join(suiteRoot, `work-${mode.id}`)
      mkdirSync(logDir, { recursive: true })
      mkdirSync(workDir, { recursive: true })
      const controlPath = path.join(logDir, "control.json")
      writeFileSync(controlPath, "{}")
      const resultFile = path.join(suiteRoot, `result-${mode.id}.json`)
      const env = { ...process.env }
      delete env.PI_FORGE_SEARCH_FAST
      delete env.PI_FORGE_GUARD_PRELOADED
      Object.assign(env, {
        PI_FORGE_GUARD_PRELOADED: "1",
        PI_FORGE_GUARD_LOG_DIR: logDir,
        PI_FORGE_GUARD_CONTROL: controlPath,
        PI_FORGE_GUARD_WORK_DIR: workDir,
        PI_FORGE_GUARD_SHARED_DIR: sharedDir,
        PI_FORGE_DIST: dist.input,
        ...mode.env,
      })
      const child = spawnSync(process.execPath, [
        "--import", pathToFileURL(instrumentPath).href,
        fileURLToPath(import.meta.url),
        "--child-mode", mode.id,
        "--dist", dist.input,
        "--work", workDir,
        "--shared", sharedDir,
        "--result", resultFile,
      ], { stdio: "inherit", env, windowsHide: true, timeout: 10 * 60 * 1000 })
      if (child.error || child.status !== 0) {
        crash = { mode: mode.id, status: child.status, signal: child.signal, error: child.error ? String(child.error.message || child.error) : null }
      }
      if (existsSync(resultFile)) {
        try { partials[mode.id] = JSON.parse(readFileSync(resultFile, "utf8")) } catch (error) {
          crash ??= { mode: mode.id, parseError: String(error.message || error) }
        }
      }
    }
  } finally {
    if (!hasFlag("--keep-temp")) {
      try { rmSync(suiteRoot, { recursive: true, force: true, maxRetries: 5 }) } catch { /* best effort */ }
    }
  }

  const environment = partials.default?.environment || partials["fast-off"]?.environment || {}
  const scenarios = {}
  const summary = { totalChecks: 0, passedChecks: 0, failedChecks: 0, failures: [], scenarios: {}, fastPathObserved: {}, engineObserved: {} }
  for (const mode of modes) {
    const p = partials[mode.id] || {}
    summary.fastPathObserved[mode.id] = p.fastPathSeen || []
    summary.engineObserved[mode.id] = p.engineSeen || []
    for (const [name, data] of Object.entries(p.scenarios || {})) {
      scenarios[name] ??= {}
      scenarios[name][mode.id] = data
      summary.scenarios[name] ??= {}
      summary.scenarios[name][mode.id] = { pass: data.pass === true, failed: Object.entries(data.checks || {}).filter(([, c]) => !c.pass).map(([k]) => k) }
      for (const [checkName, check] of Object.entries(data.checks || {})) {
        summary.totalChecks++
        if (check.pass) summary.passedChecks++
        else {
          summary.failedChecks++
          summary.failures.push({ scenario: name, mode: mode.id, check: checkName, detail: check.detail ?? null })
        }
      }
    }
  }

  const merged = {
    task: "accelerate-native-project-search 2.3 / 2.5 black-box guard",
    recordedAt: new Date().toISOString(),
    driver: "archive/2026-12-22-search/guard/verify.mjs",
    preload: "archive/2026-12-22-search/guard/instrument.mjs (+ fs-meter.cjs shared; worker-preload.cjs injected via -r)",
    dist: {
      input: dist.input,
      resolvedEntry: dist.entry,
      distRoot: dist.distRoot,
      sha256: hashes,
      labels,
    },
    environment,
    modes: modes.map(m => ({ id: m.id, env: m.env, fastPathObserved: summary.fastPathObserved[m.id], engineObserved: summary.engineObserved[m.id] })),
    scenarios,
    summary,
    crash,
    observationLimits: [
      "Black-box through dist runForgeSearch + assert seam; no real Pi TUI/RPC/model session (prohibited) so UI confirm rendering is not exercised.",
      "Read counts come from runtime-patched node:fs/promises + node:fs openSync/readSync/closeSync and metadata sync APIs in the main thread and every worker_thread. Because eval workers ignore --import on Node v24.14.0, the worker preload is injected as a CJS `-r` module; it also subscribes the per-thread 'pi-forge:win-read' diagnostics channel so native/Koffi handle reads (which never touch node:fs) are metered on the same timeline. The Windows FileShare.None exclusive-handle canary remains the OS-level backstop for any uninstrumented path.",
      "Slow disk is injected as a delay in wrapped FileHandle.read/readFile, wrapped sync openSync/readSync, and synchronously in the 'pi-forge:win-read' subscriber on open-start/read-start publish, not physical disk latency. Cancellation records read starts after settle and completions of already-started reads separately; an OS/native read already in flight may complete after the JS result settles unless the engine cancels/terminates it.",
      "Fake rg stall/fail-fast is injected by substituting the spawned child through ChildProcess.prototype.spawn after recording the original original argv/stdin. It tests control flow/cleanup, not real ripgrep behavior.",
      "Slots are inspected through dist search-pool exports when present; otherwise the slot checks are marked unsupported.",
      "Synthetic Windows temp trees only; current temp tree uses one local NTFS volume. Old dist results are pinned candidate-638b4bd (second-item candidate), not formal 0.5.0.",
    ],
  }
  writeFileSync(outPath, JSON.stringify(merged, null, 2) + "\n")
  console.log(JSON.stringify({
    outPath,
    dist: merged.dist,
    modes: merged.modes,
    summary: {
      totalChecks: summary.totalChecks,
      passedChecks: summary.passedChecks,
      failedChecks: summary.failedChecks,
      failures: summary.failures,
      scenarios: summary.scenarios,
    },
    crash,
  }, null, 2))
  process.exit(crash ? 1 : 0)
}

// ===========================================================================
// Child: one mode in a fresh, preloaded process.
// ===========================================================================
const modeId = argValue("--child-mode") || "default"
const distSpec = resolveDist(argValue("--dist") || process.env.PI_FORGE_DIST)
const workDir = process.env.PI_FORGE_GUARD_WORK_DIR || argValue("--work")
const sharedDir = process.env.PI_FORGE_GUARD_SHARED_DIR || argValue("--shared")
const resultFile = argValue("--result")
const logDir = process.env.PI_FORGE_GUARD_LOG_DIR
const controlPath = process.env.PI_FORGE_GUARD_CONTROL
if (!workDir || !logDir || !controlPath) throw new Error("guard child missing work/log/control env")
const baseEnv = { ...process.env }
const homeDir = path.join(workDir, "home")
mkdirSync(homeDir, { recursive: true })
mkdirSync(path.join(homeDir, ".config"), { recursive: true })
const casesDir = path.join(workDir, "cases")
mkdirSync(casesDir, { recursive: true })

const log = (...a) => console.log(`[${modeId}]`, ...a)
const distModule = await import(pathToFileURL(distSpec.entry).href)
const runForgeSearch = distModule.runForgeSearch
if (typeof runForgeSearch !== "function") throw new Error(`dist entry does not export runForgeSearch: ${distSpec.entry}`)
let pool = null
try { pool = await import(pathToFileURL(path.join(path.dirname(distSpec.entry), "search-pool.js")).href) } catch { /* slot checks unsupported */ }

const fastPathSeen = new Set()
const engineSeen = new Set()

function caseDir(name) {
  const d = path.join(casesDir, name)
  mkdirSync(d, { recursive: true })
  return d
}
function setControl(obj) { writeFileSync(controlPath, JSON.stringify(obj)) }
function normPath(p) { return path.resolve(String(p)).replaceAll("/", "\\").toLowerCase() }
function underPath(p, dir) {
  const np = normPath(p), nd = normPath(dir)
  return np === nd || np.startsWith(nd + "\\")
}
function eqPath(a, b) { return normPath(a) === normPath(b) }
function countOccurrences(text, needle) {
  if (!needle) return 0
  let count = 0, at = 0
  while ((at = text.indexOf(needle, at)) !== -1) { count++; at += needle.length }
  return count
}

function clearLogs() {
  if (!existsSync(logDir)) return
  for (const f of readdirSync(logDir)) {
    if (/^(read|spawn|stdin)-/.test(f)) {
      try { rmSync(path.join(logDir, f), { force: true }) } catch { /* best effort */ }
    }
  }
}
function readJsonl(prefix) {
  const out = []
  if (!existsSync(logDir)) return out
  for (const f of readdirSync(logDir)) {
    if (!f.startsWith(prefix) || !f.endsWith(".jsonl")) continue
    let text = ""
    try { text = readFileSync(path.join(logDir, f), "utf8") } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { /* ignore partial */ }
    }
  }
  out.sort((a, b) => (a.t ?? 0) - (b.t ?? 0))
  return out
}
function collectFs() { return readJsonl("read-") }
function collectSpawns() {
  const raw = readJsonl("spawn-")
  const map = new Map()
  for (const e of raw) {
    const key = `${e.pid}-${e.tid}-${e.seq}`
    let x = map.get(key)
    if (!x) { x = { pid: e.pid, tid: e.tid, seq: e.seq }; map.set(key, x) }
    if (e.type === "spawn-start") {
      x.file = e.file; x.argv = e.argv; x.childPid = e.childPid; x.rg = e.rg
      x.substituted = e.substituted; x.dump = e.dump; x.startT = e.t
    } else if (e.type === "spawn-close") {
      x.closed = true; x.closeT = e.t; x.code = e.code; x.signal = e.signal
    } else if (e.type === "spawn-error") {
      x.spawnError = e.error; x.startT = e.t
    }
  }
  const list = [...map.values()].sort((a, b) => (a.startT ?? 0) - (b.startT ?? 0))
  for (const s of list) {
    if (s.dump && existsSync(s.dump)) {
      try { s.stdin = readFileSync(s.dump) } catch { /* ignore */ }
    }
  }
  return list
}
function stripExe(spawn) {
  const argv = Array.isArray(spawn.argv) ? spawn.argv : []
  if (argv.length && spawn.file && normPath(argv[0]) === normPath(spawn.file)) return argv.slice(1)
  return argv.slice()
}
function stdinText(spawn) { return spawn.stdin ? spawn.stdin.toString("utf8") : "" }
function spawnSummary(spawns) {
  return spawns.map(s => ({
    file: s.file ? path.basename(s.file) : null,
    originalFile: s.file,
    childPid: s.childPid ?? null,
    rg: !!s.rg,
    substituted: s.substituted ?? null,
    argvTail: stripExe(s),
    closed: !!s.closed,
    code: s.code ?? null,
    signal: s.signal ?? null,
    stdinBytes: s.stdin ? s.stdin.length : 0,
    stdinSha256: s.stdin ? createHash("sha256").update(s.stdin).digest("hex") : null,
    stdinPreview: s.stdin ? s.stdin.toString("utf8").slice(0, 1500) : null,
  }))
}
function eventsForPath(events, p, types) {
  const n = normPath(p)
  return events.filter(e => typeof e.path === "string" && normPath(e.path) === n && (!types || types.includes(e.type)))
}
function uniqueOpenPaths(events, dir) {
  const set = new Set()
  for (const e of events) {
    if (e.type !== "open-start" || typeof e.path !== "string") continue
    if (!dir || underPath(e.path, dir)) set.add(normPath(e.path))
  }
  return [...set]
}
function outsideAccessEvents(events, dir) {
  const types = new Set(["open-start", "read-start", "opendir-start", "readdir-start", "readfile-start"])
  return events.filter(e => typeof e.path === "string" && underPath(e.path, dir) && types.has(e.type))
}
function lateEvents(events, settledAt, toleranceMs = 25, dir = null) {
  const cutoff = settledAt + toleranceMs
  const starts = new Set(["open-start", "read-start", "opendir-start", "readdir-start", "readfile-start"])
  const ends = new Set(["open-end", "read-end", "opendir-end", "readdir-end", "readfile-end"])
  const relevant = events.filter(e => !dir || (typeof e.path === "string" && underPath(e.path, dir)))
  return {
    cutoff,
    starts: relevant.filter(e => starts.has(e.type) && e.t > cutoff),
    ends: relevant.filter(e => ends.has(e.type) && e.t > cutoff),
  }
}
// All result-bearing fs events must lie inside [startedAt, settledAt+tolerance].

async function slotCheck() {
  if (!pool || typeof pool.acquireEngineSlot !== "function" || typeof pool.releaseEngineSlot !== "function") {
    return { supported: false }
  }
  const limit = Number(pool.ENGINE_GLOBAL_LIMIT ?? 8)
  const acquired = []
  let blocked = false
  try {
    for (let i = 0; i < limit; i++) {
      const ac = new AbortController()
      const p = pool.acquireEngineSlot(ac.signal)
      const ok = await Promise.race([p.then(() => true, () => false), sleep(250).then(() => false)])
      if (!ok) {
        blocked = true
        ac.abort()
        await p.catch(() => {})
        break
      }
      acquired.push(i)
    }
  } finally {
    for (let i = 0; i < acquired.length; i++) pool.releaseEngineSlot()
  }
  return { supported: true, limit, acquired: acquired.length, leaked: acquired.length < limit, blocked }
}

function psQuote(value) { return "'" + String(value).replaceAll("'", "''") + "'" }
async function lockExclusive(file) {
  const script = `$ErrorActionPreference='Stop'; $f=[System.IO.File]::Open(${psQuote(file)},'Open','Read','None'); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $f.Close()`
  const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: baseEnv,
  })
  let out = "", err = ""
  ps.stdout.on("data", d => { out += d })
  ps.stderr.on("data", d => { err += d })
  const locked = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 8000)
    const check = () => { if (out.includes("LOCKED")) { clearTimeout(timer); resolve(true) } }
    ps.stdout.on("data", check)
    ps.on("error", () => { clearTimeout(timer); resolve(false) })
    ps.on("exit", () => { clearTimeout(timer); resolve(false) })
  })
  if (!locked) {
    try { ps.kill() } catch { /* ignore */ }
    throw new Error(`failed to acquire exclusive canary ${file}: ${err || out}`)
  }
  return {
    file,
    pid: ps.pid,
    async release() {
      try { ps.stdin.write("\n") } catch { /* ignore */ }
      await new Promise(resolve => {
        if (ps.exitCode !== null) return resolve()
        const timer = setTimeout(() => { try { ps.kill() } catch { /* ignore */ } resolve() }, 2000)
        ps.once("close", () => { clearTimeout(timer); resolve() })
      })
    },
  }
}
async function tryOpen(file) {
  try {
    const h = await fsPromises.open(file, "r")
    await h.close()
    return { failed: false }
  } catch (error) {
    return { failed: true, code: error?.code ?? null, message: String(error?.message || error) }
  }
}

async function invoke(kind, input, root, opts = {}) {
  const {
    timeoutMs, abortAfterMs, preAborted = false, assertFn, options = {},
    label = "guard-case", allow = true, graceMs = 0,
  } = opts
  clearLogs()
  const assertCalls = []
  const assertImpl = async (raw, sig) => {
    assertCalls.push({
      t: now(), action: raw?.action ?? null, purpose: raw?.purpose ?? null,
      resources: raw?.resources ?? [],
      metadata: raw?.metadata ? {
        pattern: raw.metadata.pattern, path: raw.metadata.path, include: raw.metadata.include, root: raw.metadata.root,
      } : undefined,
    })
    if (assertFn) return await assertFn(raw, sig, assertCalls.length)
    return allow
  }
  const ac = new AbortController()
  if (preAborted) ac.abort()
  let timer
  if (abortAfterMs !== undefined) {
    timer = setTimeout(() => { try { ac.abort() } catch { /* ignore */ } }, abortAfterMs)
  }
  const cleanType = abortAfterMs !== undefined || preAborted
  const saved = {}
  for (const k of ["USERPROFILE", "HOME", "XDG_CONFIG_HOME"]) saved[k] = process.env[k]
  process.env.USERPROFILE = homeDir
  process.env.HOME = homeDir
  process.env.XDG_CONFIG_HOME = path.join(homeDir, ".config")
  const startedAt = now()
  const startedPerf = performance.now()
  let rawResult, rawError
  try {
    rawResult = await runForgeSearch(kind, input, root, label, assertImpl, cleanType ? ac.signal : undefined, { timeoutMs, ...options })
  } catch (error) {
    rawError = error
  } finally {
    if (timer) clearTimeout(timer)
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  const settledAt = now()
  const elapsedMs = performance.now() - startedPerf
  const res = rawError?.result ?? rawResult
  const md = res?.metadata
  if (md && typeof md === "object") {
    if (Object.prototype.hasOwnProperty.call(md, "fastPath")) fastPathSeen.add(String(md.fastPath))
    if (md.engine !== undefined) engineSeen.add(String(md.engine))
  }
  if (graceMs > 0) await sleep(graceMs)
  return { startedAt, settledAt, elapsedMs, rawResult, rawError, assertCalls, res, md }
}

function outcome(inv) {
  const e = inv.rawError
  return {
    ok: !!inv.rawResult,
    error: e ? { name: e?.name ?? null, kind: e?.kind ?? null, code: e?.code ?? null, message: String(e?.message ?? e) } : null,
    status: inv.md?.status ?? null,
    complete: inv.md?.complete ?? null,
    reason: inv.md?.reason ?? null,
    engine: inv.md?.engine ?? null,
    fastPath: inv.md && Object.prototype.hasOwnProperty.call(inv.md, "fastPath") ? inv.md.fastPath : null,
    metadata: inv.md ?? null,
    contentPreview: inv.res?.content ? String(inv.res.content).slice(0, 800) : null,
    outputCount: Array.isArray(inv.res?.output) ? inv.res.output.length : null,
    outputPaths: Array.isArray(inv.res?.output)
      ? inv.res.output.map(x => x?.entry?.path ?? x?.path ?? (typeof x === "string" ? x : null)).slice(0, 30)
      : null,
    elapsedMs: Math.round(inv.elapsedMs * 10) / 10,
    assertCalls: inv.assertCalls,
  }
}
function checksAll(checks) {
  const all = Object.values(checks)
  return all.every(c => c.pass === true || c.skipped === true)
}
function check(checks, name, pass, detail) {
  checks[name] = detail === undefined ? { pass: !!pass } : { pass: !!pass, detail }
}
function externalRequests(inv) {
  return inv.assertCalls.filter(c => c.action === "external_directory")
}
function backendMetadata(inv) {
  return {
    engine: inv.md?.engine ?? null,
    fastPath: inv.md && Object.prototype.hasOwnProperty.call(inv.md, "fastPath") ? inv.md.fastPath : "absent",
    complete: inv.md?.complete ?? null,
    status: inv.md?.status ?? null,
  }
}

function ensureDenseTree() {
  const dense = path.join(sharedDir, "dense10k")
  const marker = path.join(dense, ".built")
  if (existsSync(marker)) return dense
  rmSync(dense, { recursive: true, force: true })
  mkdirSync(dense, { recursive: true })
  for (let d = 0; d < 100; d++) {
    const sub = path.join(dense, `d${String(d).padStart(3, "0")}`)
    mkdirSync(sub)
    for (let f = 0; f < 100; f++) {
      writeFileSync(path.join(sub, `f${String(f).padStart(3, "0")}.txt`), `needle dense-${d}-${f}\n`)
    }
  }
  writeFileSync(marker, "ok\n")
  log("built shared dense 10k tree", dense)
  return dense
}

// ---------------------------------------------------------------------------
// Scenario 1: exclusive-handle canary positive/negative + read instrumentation
// ---------------------------------------------------------------------------
async function scenarioCanary() {
  const checks = {}
  const root = caseDir("canary")
  const allowed = path.join(root, "allowed.txt")
  const canary = path.join(root, "canary.txt")
  const ignored = path.join(root, "ignored.txt")
  writeFileSync(allowed, "needle ALLOWED_BODY\n")
  writeFileSync(canary, "needle CANARY_BODY\n")
  writeFileSync(ignored, "needle IGNORED_BODY\n")
  writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n")
  setControl({})

  const unlocked = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "canary-unlocked", graceMs: 80 })
  const unlockedFs = collectFs()
  check(checks, "unlocked-control-succeeds", unlocked.rawResult?.metadata?.complete === true && unlocked.rawResult?.metadata?.matches === 2, outcome(unlocked))
  check(checks, "read-instrumentation-sees-unlocked-canary", eventsForPath(unlockedFs, canary, ["open-start"]).length >= 1 && eventsForPath(unlockedFs, allowed, ["open-start"]).length >= 1, {
    canaryOpens: eventsForPath(unlockedFs, canary, ["open-start"]).length,
    allowedOpens: eventsForPath(unlockedFs, allowed, ["open-start"]).length,
    threads: [...new Set(unlockedFs.filter(e => underPath(e.path || "", root)).map(e => e.tid))],
    backend: backendMetadata(unlocked),
  })

  let lock = await lockExclusive(canary)
  try {
    const direct = await tryOpen(canary)
    check(checks, "positive-control-exclusive-handle-blocks-open", direct.failed && direct.code === "EBUSY", direct)
    const locked = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "canary-locked", graceMs: 120 })
    const lockedFs = collectFs()
    const opens = eventsForPath(lockedFs, canary, ["open-start", "open-end"])
    check(checks, "locked-included-canary-fails-loudly", !locked.rawResult && locked.rawError != null && (locked.md?.complete !== true), outcome(locked))
    check(checks, "locked-included-canary-open-attempt-instrumented", eventsForPath(lockedFs, canary, ["open-start"]).length >= 1, {
      canaryOpenStarts: eventsForPath(lockedFs, canary, ["open-start"]).length,
      events: opens.slice(0, 8),
      backend: backendMetadata(locked),
    })
    check(checks, "locked-included-canary-not-silent-zero", !(locked.rawResult?.metadata?.complete === true && locked.rawResult?.metadata?.matches === 0), outcome(locked))
  } finally {
    await lock.release()
  }
  await sleep(80)

  lock = await lockExclusive(ignored)
  try {
    const directIgnored = await tryOpen(ignored)
    check(checks, "negative-control-exclusive-handle-blocks-open", directIgnored.failed && directIgnored.code === "EBUSY", directIgnored)
    const ignoredRun = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "canary-ignored-locked", graceMs: 80 })
    const ignoredFs = collectFs()
    check(checks, "locked-ignored-file-not-read-and-search-succeeds",
      ignoredRun.rawResult?.metadata?.complete === true && ignoredRun.rawResult?.metadata?.matches === 2 &&
      eventsForPath(ignoredFs, ignored, ["open-start"]).length === 0,
      {
        outcome: outcome(ignoredRun),
        ignoredOpenStarts: eventsForPath(ignoredFs, ignored, ["open-start"]).length,
        backend: backendMetadata(ignoredRun),
      })
  } finally {
    await lock.release()
  }
  return { checks, pass: checksAll(checks), backend: backendMetadata(unlocked) }
}

// ---------------------------------------------------------------------------
// Scenario 2: external link rejection (follow:false), follow:true auth,
//             hard-link dedup
// ---------------------------------------------------------------------------
async function scenarioLinksAndHardlinks() {
  const checks = {}
  const root = caseDir("links-project")
  const outside = path.join(casesDir, "links-outside")
  mkdirSync(path.join(outside, "sub"), { recursive: true })
  const secret = path.join(outside, "secret.txt")
  const deep = path.join(outside, "sub", "deep.txt")
  writeFileSync(secret, "needle OUTSIDE_SECRET\n")
  writeFileSync(deep, "needle DEEP_SECRET\n")
  mkdirSync(path.join(root, "normal"), { recursive: true })
  writeFileSync(path.join(root, "normal", "ok.txt"), "needle NORMAL_OK\n")
  const h1 = path.join(root, "h1.txt")
  const h2 = path.join(root, "h2.txt")
  writeFileSync(h1, "needle HARDLINK_BODY\n")
  linkSync(h1, h2)
  const junction = path.join(root, "link")
  symlinkSync(outside, junction, "junction")

  setControl({})
  let lock = await lockExclusive(secret)
  const linkCases = [
    { id: "grep-explicit-link-root", kind: "grep", input: { pattern: "needle", literal: true, path: "link", follow: false } },
    { id: "grep-parent-link-segment", kind: "grep", input: { pattern: "needle", literal: true, path: path.join("link", "sub"), follow: false } },
    { id: "grep-explicit-link-file", kind: "grep", input: { pattern: "needle", literal: true, path: path.join("link", "secret.txt"), follow: false } },
    { id: "glob-explicit-link-root", kind: "glob", input: { pattern: "*", path: "link", follow: false } },
    { id: "glob-parent-link-segment", kind: "glob", input: { pattern: "*", path: path.join("link", "sub"), follow: false } },
  ]
  const linkObservations = []
  try {
    const direct = await tryOpen(secret)
    check(checks, "outside-canary-exclusive-control", direct.failed && direct.code === "EBUSY", direct)
    for (const c of linkCases) {
      const inv = await invoke(c.kind, c.input, root, { label: c.id, graceMs: 80 })
      const fs = collectFs()
      const outsideEvents = outsideAccessEvents(fs, outside)
      const ext = externalRequests(inv)
      const linkError = inv.rawError?.message || inv.res?.content || ""
      check(checks, `${c.id}-rejected-before-auth-and-read`,
        !inv.rawResult && /symbolic link|junction/i.test(linkError) && /real path/i.test(linkError) && ext.length === 0 && outsideEvents.length === 0,
        {
          outcome: outcome(inv),
          errorText: linkError.slice(0, 300),
          externalRequests: ext,
          outsideAccessEvents: outsideEvents.slice(0, 12).map(e => ({ type: e.type, path: e.path, tid: e.tid })),
          backend: backendMetadata(inv),
        })
      linkObservations.push({ id: c.id, outcome: outcome(inv), ext: ext.length, outsideEvents: outsideEvents.length })
    }
  } finally {
    await lock.release()
  }
  await sleep(80)

  const followAllowed = await invoke("grep", { pattern: "needle", literal: true, path: "link", follow: true }, root, { label: "follow-true-link", graceMs: 80 })
  check(checks, "follow-true-external-link-authorized",
    followAllowed.rawResult?.metadata?.complete === true && externalRequests(followAllowed).length > 0,
    { outcome: outcome(followAllowed), externalRequests: externalRequests(followAllowed), backend: backendMetadata(followAllowed) })

  const unlinked = await invoke("grep", { pattern: "needle", literal: true, path: "normal", follow: false }, root, { label: "follow-false-normal", graceMs: 60 })
  check(checks, "follow-false-unlinked-root-works",
    unlinked.rawResult?.metadata?.complete === true && unlinked.rawResult?.metadata?.matches === 1,
    { outcome: outcome(unlinked), backend: backendMetadata(unlinked) })

  const hardGrep = await invoke("grep", { pattern: "HARDLINK_BODY", literal: true, follow: false }, root, { label: "hardlink-grep", graceMs: 100 })
  const hardGrepFs = collectFs()
  const hardSpawns = collectSpawns().filter(s => s.rg)
  const hardOpenStarts = hardGrepFs.filter(e => e.type === "open-start" && (eqPath(e.path, h1) || eqPath(e.path, h2)))
  const hardStdin = hardSpawns.map(stdinText).join("")
  const hardResults = Array.isArray(hardGrep.rawResult?.output)
    ? hardGrep.rawResult.output.filter(x => {
      const p = x?.entry?.path ?? x?.path ?? ""
      return eqPath(path.join(root, p), h1) || eqPath(path.join(root, p), h2)
    })
    : []
  check(checks, "hardlink-grep-dedup-result-and-single-read",
    hardGrep.rawResult?.metadata?.complete === true && hardResults.length === 1 &&
    Number(hardGrep.rawResult?.metadata?.duplicates ?? 0) >= 1 && hardOpenStarts.length <= 1 &&
    countOccurrences(hardStdin, "HARDLINK_BODY") === 1,
    {
      outcome: outcome(hardGrep),
      hardResultCount: hardResults.length,
      duplicates: hardGrep.rawResult?.metadata?.duplicates,
      hardOpenStarts: hardOpenStarts.length,
      stdinHits: countOccurrences(hardStdin, "HARDLINK_BODY"),
      backend: backendMetadata(hardGrep),
    })

  const hardGlob = await invoke("glob", { pattern: "*", follow: false }, root, { label: "hardlink-glob", graceMs: 80 })
  const hardGlobFs = collectFs()
  const hardGlobOpenStarts = hardGlobFs.filter(e => e.type === "open-start" && (eqPath(e.path, h1) || eqPath(e.path, h2)))
  const hardGlobResults = Array.isArray(hardGlob.rawResult?.output)
    ? hardGlob.rawResult.output.filter(x => {
      const p = x?.entry?.path ?? x?.path ?? ""
      return eqPath(path.join(root, p), h1) || eqPath(path.join(root, p), h2)
    })
    : []
  check(checks, "hardlink-glob-dedup-no-reads",
    hardGlob.rawResult?.metadata?.complete === true && hardGlobResults.length === 1 &&
    Number(hardGlob.rawResult?.metadata?.duplicates ?? 0) >= 1 &&
    Number(hardGlob.rawResult?.metadata?.read ?? -1) === 0 && hardGlobOpenStarts.length === 0,
    {
      outcome: outcome(hardGlob),
      hardResultCount: hardGlobResults.length,
      duplicates: hardGlob.rawResult?.metadata?.duplicates,
      hardOpenStarts: hardGlobOpenStarts.length,
      backend: backendMetadata(hardGlob),
    })
  return { checks, pass: checksAll(checks), linkObservations }
}

// ---------------------------------------------------------------------------
// Scenario 3: real rg argv + stdin capture
// ---------------------------------------------------------------------------
async function scenarioRgArgvStdin() {
  const checks = {}
  const root = caseDir("rg-argv")
  writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n")
  writeFileSync(path.join(root, "allowed.txt"), "needle ALLOWED_MARK_1\n")
  writeFileSync(path.join(root, "ignored.txt"), "needle IGNORED_MARK_2\n")
  mkdirSync(path.join(root, "sub"), { recursive: true })
  writeFileSync(path.join(root, "sub", "empty.txt"), "")
  setControl({})
  const inv = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "argv-stdin", graceMs: 120 })
  const fs = collectFs()
  const rgSpawns = collectSpawns().filter(s => s.rg)
  const s = rgSpawns[0]
  const tail = s ? stripExe(s) : []
  const markerIdx = tail.findIndex((x, i) => x === "-e" && i + 1 < tail.length && String(tail[i + 1]).startsWith("forge"))
  const marker = markerIdx >= 0 ? tail[markerIdx + 1] : null
  const dashDash = tail.lastIndexOf("--")
  const afterDash = dashDash >= 0 ? tail.slice(dashDash + 1) : []
  const stdin = s ? stdinText(s) : ""
  const flags = ["--no-config", "--text", "--encoding", "none", "--json", "--line-buffered", "--fixed-strings"]
  const flagShapeOk = flags.every(f => tail.includes(f)) &&
    tail.includes("-e") && tail.includes("needle") && !!marker && tail.includes("-e") &&
    afterDash.length === 1 && afterDash[0] === "-"
  const noPathsInArgv = !afterDash.some(x => x !== "-")
  check(checks, "rg-single-real-spawn", rgSpawns.length === 1 && s?.substituted == null, { spawns: spawnSummary(collectSpawns()) })
  check(checks, "rg-argv-vector-and-stdin-only",
    flagShapeOk && noPathsInArgv &&
    inv.rawResult?.metadata?.complete === true && inv.rawResult?.metadata?.matches === 1 &&
    stdin.length > 0 && stdin.includes("ALLOWED_MARK_1") &&
    !stdin.includes("IGNORED_MARK_2") &&
    countOccurrences(stdin, marker || "___no_marker___") >= 1,
    {
      argvTail: tail,
      marker,
      stdoutStdinBytes: Buffer.byteLength(stdin),
      markerOccurrences: marker ? countOccurrences(stdin, marker) : 0,
      stdinPreview: stdin.slice(0, 500),
      ignoredOpenStarts: eventsForPath(fs, path.join(root, "ignored.txt"), ["open-start"]).length,
      outcome: outcome(inv),
      backend: backendMetadata(inv),
    })
  return { checks, pass: checksAll(checks), argvTail: tail, stdinPreview: stdin.slice(0, 1000) }
}

// ---------------------------------------------------------------------------
// Scenario 4: empty-output rg stall
// ---------------------------------------------------------------------------
async function scenarioEmptyOutputStall() {
  const checks = {}
  const root = caseDir("rg-stall")
  writeFileSync(path.join(root, "a.txt"), "needle STALL_BODY\n")
  setControl({ fakeRg: "stall-empty-output" })
  const inv = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "rg-stall", timeoutMs: 300, graceMs: 200 })
  const fs = collectFs()
  const spawns = collectSpawns()
  const rgSpawns = spawns.filter(s => s.rg)
  const slots = await slotCheck()
  const late = lateEvents(fs, inv.settledAt, 25, root)
  check(checks, "empty-output-rg-times-out-bounded",
    !inv.rawResult && (inv.rawError?.kind === "timed_out" || inv.md?.status === "timeout") &&
    inv.elapsedMs <= 300 + 2000,
    { outcome: outcome(inv), elapsedMs: inv.elapsedMs, backend: backendMetadata(inv) })
  check(checks, "empty-output-rg-single-substituted-child-killed",
    rgSpawns.length === 1 && rgSpawns[0].substituted === "stall-empty-output" &&
    rgSpawns[0].closed === true && rgSpawns.filter(s => !s.closed).length === 0,
    { spawns: spawnSummary(spawns) })
  check(checks, "empty-output-rg-no-late-tree-reads",
    late.starts.length === 0 && late.ends.length === 0,
    { lateStarts: late.starts.length, lateEnds: late.ends.length, treeOpenStarts: uniqueOpenPaths(fs, root).length })
  check(checks, "empty-output-rg-slots-free",
    slots.supported ? slots.leaked === false : true,
    slots.supported ? slots : { ...slots, skipped: true })

  setControl({})
  const after = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "rg-stall-after", timeoutMs: 1500, graceMs: 80 })
  const afterSpawns = collectSpawns().filter(s => s.rg)
  check(checks, "empty-output-rg-followup-normal-search-works",
    after.rawResult?.metadata?.complete === true && after.rawResult?.metadata?.matches === 1 &&
    afterSpawns.length === 1 && afterSpawns[0].substituted == null,
    { outcome: outcome(after), spawns: spawnSummary(collectSpawns()) })
  return { checks, pass: checksAll(checks), stallElapsedMs: inv.elapsedMs }
}

// ---------------------------------------------------------------------------
// Scenario 5: queue timeout (zero start) + pre-abort cancellation
// ---------------------------------------------------------------------------
async function scenarioQueueAndPreCancel() {
  const checks = {}
  const root = caseDir("queue")
  writeFileSync(path.join(root, "a.txt"), "needle QUEUE_BODY\n")
  setControl({})
  const supported = !!(pool && typeof pool.acquireEngineSlot === "function" && typeof pool.releaseEngineSlot === "function")
  let queueInfo = { supported }
  if (supported) {
    const limit = Number(pool.ENGINE_GLOBAL_LIMIT ?? 8)
    const held = []
    let q
    try {
      for (let i = 0; i < limit; i++) held.push(await pool.acquireEngineSlot())
      q = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "queue-timeout", timeoutMs: 120, graceMs: 100 })
    } finally {
      for (let i = 0; i < held.length; i++) pool.releaseEngineSlot()
    }
    const sp = collectSpawns().filter(s => s.rg)
    const fs = collectFs()
    queueInfo = {
      supported, limit,
      outcome: outcome(q),
      rgSpawns: sp.length,
      treeOpenStarts: uniqueOpenPaths(fs, root).length,
    }
    check(checks, "queued-search-times-out-within-bound",
      !q.rawResult && (q.rawError?.kind === "timed_out" || q.md?.status === "timeout") && q.elapsedMs <= 120 + 2000,
      queueInfo)
    check(checks, "queued-search-zero-authorization-start",
      q.assertCalls.length === 0 && sp.length === 0 && uniqueOpenPaths(fs, root).length === 0,
      queueInfo)
    const afterRelease = await sleep(50).then(() => slotCheck())
    check(checks, "queue-release-restores-slots", afterRelease.supported ? afterRelease.leaked === false : true, afterRelease)
  } else {
    check(checks, "queue-slot-inspection-supported", true, { skipped: true, reason: "search-pool exports unavailable" })
  }

  const pre = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "pre-aborted", preAborted: true, timeoutMs: 5000, graceMs: 80 })
  const preSpawns = collectSpawns().filter(s => s.rg)
  const preFs = collectFs()
  const preSlots = await slotCheck()
  check(checks, "pre-aborted-zero-start-and-cancel-status",
    !pre.rawResult && (pre.rawError?.kind === "aborted" || pre.md?.status === "cancelled") &&
    pre.assertCalls.length === 0 && preSpawns.length === 0 && uniqueOpenPaths(preFs, root).length === 0 &&
    pre.elapsedMs < 1000,
    { outcome: outcome(pre), spawns: preSpawns.length, opens: uniqueOpenPaths(preFs, root).length })
  check(checks, "pre-aborted-slots-free", preSlots.supported ? preSlots.leaked === false : true, preSlots)

  const normal = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "queue-after", timeoutMs: 1500, graceMs: 60 })
  check(checks, "queue-followup-normal-search-works",
    normal.rawResult?.metadata?.complete === true && normal.rawResult?.metadata?.matches === 1,
    outcome(normal))
  return { checks, pass: checksAll(checks), queueInfo }
}

// ---------------------------------------------------------------------------
// Scenario 6: slow disk cancellation, late reads, slot reuse
// ---------------------------------------------------------------------------

// lateEvents variant used while a scenario is still allowed to produce events:
// classifies late activity into (a) completions of reads that started BEFORE
// the settle (in-flight drain — expected for the current wiring), and (b) NEW
// fs activity (open/opendir/read starts) after the settle, which must stay
// zero for every version.
function lateSplit(events, settledAt, toleranceMs, dir) {
  const cutoff = settledAt + toleranceMs
  const starts = new Set(["open-start", "read-start", "opendir-start", "readdir-start", "readfile-start"])
  const ends = new Set(["open-end", "read-end", "opendir-end", "readdir-end", "readfile-end"])
  const relevant = events.filter(e => !dir || (typeof e.path === "string" && underPath(e.path, dir)))
  const startedKeys = new Set()
  for (const e of relevant) if (starts.has(e.type) && e.t <= cutoff) startedKeys.add(`${normPath(e.path)}:${e.type}`)
  const endsLate = relevant.filter(e => ends.has(e.type) && e.t > cutoff)
  const inflightEnds = endsLate.filter(e => startedKeys.has(`${normPath(e.path)}:${e.type.replace("-end", "-start")}`))
  const orphanEnds = endsLate.filter(e => !startedKeys.has(`${normPath(e.path)}:${e.type.replace("-end", "-start")}`))
  return {
    cutoff,
    newStarts: relevant.filter(e => starts.has(e.type) && e.t > cutoff),
    inflightEnds,
    orphanEnds,
  }
}

async function scenarioSlowDisk() {
  const checks = {}
  const root = caseDir("slow-read")
  for (let i = 0; i < 40; i++) writeFileSync(path.join(root, `slow_${String(i).padStart(2, "0")}.txt`), `needle SLOW_BODY_${i}\n`)
  setControl({ slow: { substring: "slow_", delayMs: 150 } })
  // Budget 250ms: must be long enough for the walk to reach the delayed
  // reads (90ms only opened handles in earlier runs, never read), yet short
  // enough that the 150ms per-read injection fires while reads are in flight.
  // On slow/loaded machines the 250ms run can time out before any tree read
  // starts; retry once with 400ms (still far below the ~1.5s the delayed
  // reads would take) so the injection is actually exercised.
  let inv, fs, budgetMs = 250, attempts = 0
  for (const attemptBudget of [250, 400]) {
    attempts++
    budgetMs = attemptBudget
    inv = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: `slow-disk-${attemptBudget}`, timeoutMs: attemptBudget, graceMs: 900 })
    fs = collectFs()
    const anyRead = fs.some(e => (e.type === "read-start" || e.type === "slow-delay") && underPath(e.path || "", root))
    if (anyRead) break
    await sleep(150)
  }
  const spawns = collectSpawns()
  const rgSpawns = spawns.filter(s => s.rg)
  const slots = await slotCheck()
  const late = lateSplit(fs, inv.settledAt, 25, root)
  const openStarts = fs.filter(e => e.type === "open-start" && underPath(e.path || "", root))
  const readStarts = fs.filter(e => e.type === "read-start" && underPath(e.path || "", root))
  const readEnds = fs.filter(e => e.type === "read-end" && underPath(e.path || "", root))
  const slowDelays = fs.filter(e => e.type === "slow-delay" && underPath(e.path || "", root))
  const treeEvents = fs.filter(e => underPath(e.path || "", root))
  const workerTreeEvents = treeEvents.filter(e => e.tid !== 0)
  const workerReadEvents = workerTreeEvents.filter(e => e.type === "open-start" || e.type === "read-start")
  const slowFastPath = inv.md && Object.prototype.hasOwnProperty.call(inv.md, "fastPath") ? String(inv.md.fastPath) : null
  check(checks, "slow-disk-cancel-settles-within-2s",
    !inv.rawResult && (inv.md?.status === "timeout" || inv.rawError?.kind === "timed_out" || inv.md?.status === "cancelled") &&
    inv.elapsedMs <= budgetMs + 2000,
    { outcome: outcome(inv), elapsedMs: inv.elapsedMs, budgetMs, attempts, backend: backendMetadata(inv) })
  check(checks, "slow-disk-no-new-read-start-after-settle", late.newStarts.length === 0, {
    lateStartCount: late.newStarts.length,
    sample: late.newStarts.slice(0, 10).map(e => ({ type: e.type, path: e.path, t: e.t, settledAt: inv.settledAt })),
  })
  // In-flight completions after settle are RECORDED (current wiring drains
  // reads already started; a future fast path is expected to cancel them —
  // the count must be bounded and is compared against the result's read count).
  const inflight = late.inflightEnds.length
  check(checks, "slow-disk-inflight-drain-bounded",
    inflight <= Math.max(Number(inv.md?.read ?? 0), readStarts.length),
    {
      inflightEndCount: inflight,
      newStartCount: late.newStarts.length,
      sample: late.inflightEnds.slice(0, 10).map(e => ({ type: e.type, path: e.path, t: e.t, settledAt: inv.settledAt })),
      totalOpenStarts: openStarts.length, totalReadStarts: readStarts.length, totalReadEnds: readEnds.length,
      metadataRead: inv.md?.read ?? null,
      threads: [...new Set(fs.filter(e => underPath(e.path || "", root)).map(e => e.tid))],
      note: "in-flight JS reads completed after settle; counts are compared against metadata.read for the new version",
    })
  check(checks, "slow-disk-rg-children-closed-and-no-replay",
    rgSpawns.length === 1 && rgSpawns.every(s => s.closed),
    { spawns: spawnSummary(spawns) })
  check(checks, "slow-disk-slots-free", slots.supported ? slots.leaked === false : true, slots)
  check(checks, "slow-disk-injection-observed",
    slowDelays.length > 0,
    {
      slowDelayEvents: slowDelays.length,
      samples: slowDelays.slice(0, 6).map(e => ({ path: e.path, delayMs: e.delayMs, tid: e.tid, sync: !!e.sync, source: e.source || "fs" })),
      readStarts: readStarts.length,
      note: "delay must be observed on read-start (fs wrapper or win-read channel subscriber)",
    })
  if (slowFastPath !== null) {
    // A 40-file tree may legitimately stay on fallback (small-tree) or
    // activate once cumulative batches reach FAST_ACTIVATION_TOTAL; only the
    // explicit PI_FORGE_SEARCH_FAST=0 mode must always report fallback.
    check(checks, "slow-disk-fastPath-mode",
      modeId === "fast-off" ? slowFastPath === "fallback" : (slowFastPath === "active" || slowFastPath === "fallback"),
      { fastPath: slowFastPath, fastPathReason: inv.md?.fastPathReason ?? null, fastPathReader: inv.md?.fastPathReader ?? null, fastPathStats: inv.md?.fastPathStats ?? null, mode: modeId })
    if (slowFastPath === "active") {
      check(checks, "slow-disk-fast-path-worker-reads-metered",
        workerReadEvents.length > 0,
        {
          workerThreads: [...new Set(workerTreeEvents.map(e => e.tid))],
          workerReadEventCount: workerReadEvents.length,
          sources: [...new Set(treeEvents.map(e => e.source || "fs"))],
          fastPathReader: inv.md?.fastPathReader ?? null,
        })
    }
  } else {
    checks["slow-disk-fastPath-mode"] = { pass: true, skipped: true, detail: { reason: "metadata.fastPath absent (pre-fast-path dist)" } }
  }

  setControl({})
  const after = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "slow-disk-after", timeoutMs: 5000, graceMs: 80 })
  check(checks, "slow-disk-followup-normal-search-works",
    after.rawResult?.metadata?.complete === true && after.rawResult?.metadata?.matches === 40,
    outcome(after))
  return {
    checks, pass: checksAll(checks),
    observations: {
      treeUniqueOpenStarts: uniqueOpenPaths(fs, root).length,
      readStarts: readStarts.length, readEnds: readEnds.length,
      inflightEndCount: late.inflightEnds.length, newStartCount: late.newStarts.length,
      threads: [...new Set(fs.filter(e => underPath(e.path || "", root)).map(e => e.tid))],
      workerReadEvents: workerReadEvents.length,
      slowDelayEvents: slowDelays.length,
      budgetMs, attempts,
      metadataRead: inv.md?.read ?? null,
    },
  }
}

// ---------------------------------------------------------------------------
// Scenario 7: dense early stop (10k files)
// ---------------------------------------------------------------------------
async function scenarioDenseEarlyStop() {
  const checks = {}
  const dense = ensureDenseTree()
  setControl({})
  const grepInv = await invoke("grep", { pattern: "needle", literal: true, follow: false, limit: 5 }, dense, { label: "dense-grep", timeoutMs: 5000, graceMs: 150 })
  const grepFs = collectFs()
  const grepSpawns = collectSpawns().filter(s => s.rg)
  const grepLate = lateEvents(grepFs, grepInv.settledAt, 25, dense)
  const grepOpenStarts = uniqueOpenPaths(grepFs, dense)
  const grepWorkerOpenPaths = uniqueOpenPaths(grepFs.filter(e => e.tid !== 0), dense)
  const grepWorkerEvents = grepFs.filter(e => underPath(e.path || "", dense) && e.tid !== 0)
  const grepFastPath = grepInv.md && Object.prototype.hasOwnProperty.call(grepInv.md, "fastPath") ? String(grepInv.md.fastPath) : null
  const grepStdin = grepSpawns.map(stdinText).join("")
  check(checks, "dense-grep-limit5-result-partial",
    grepInv.rawResult?.metadata?.complete === false && grepInv.rawResult?.metadata?.matches === 5 &&
    grepInv.rawResult?.metadata?.reason === "result limit reached" &&
    grepInv.rawResult?.output?.length === 5,
    { outcome: outcome(grepInv), backend: backendMetadata(grepInv) })
  check(checks, "dense-grep-within-2s", grepInv.elapsedMs <= 2000, { elapsedMs: grepInv.elapsedMs })
  check(checks, "dense-grep-reads-bounded",
    grepOpenStarts.length <= 100 && Number(grepInv.md?.read ?? 0) <= 100 &&
    countOccurrences(grepStdin, "needle") <= 100,
    {
      uniqueOpenStarts: grepOpenStarts.length, metadataRead: grepInv.md?.read ?? null,
      stdinNeedleOccurrences: countOccurrences(grepStdin, "needle"), spawns: spawnSummary(grepSpawns),
    })
  check(checks, "dense-grep-no-late-reads-and-single-spawn",
    grepLate.starts.length === 0 && grepLate.ends.length === 0 && grepSpawns.length === 1 && grepSpawns.every(s => s.closed),
    { lateStarts: grepLate.starts.length, lateEnds: grepLate.ends.length, spawns: spawnSummary(grepSpawns) })

  if (grepFastPath !== null) {
    check(checks, "dense-grep-fastPath-mode",
      modeId === "fast-off" ? grepFastPath === "fallback" : grepFastPath === "active",
      { fastPath: grepFastPath, fastPathReason: grepInv.md?.fastPathReason ?? null, fastPathReader: grepInv.md?.fastPathReader ?? null, fastPathStats: grepInv.md?.fastPathStats ?? null, mode: modeId })
    if (grepFastPath === "active") {
      check(checks, "dense-grep-fast-path-worker-reads-metered",
        grepWorkerOpenPaths.length > 0,
        {
          workerOpenStarts: grepWorkerOpenPaths.length,
          workerThreads: [...new Set(grepWorkerEvents.map(e => e.tid))],
          sources: [...new Set(grepWorkerEvents.filter(e => e.type === "open-start").map(e => e.source || "fs"))],
          fastPathReader: grepInv.md?.fastPathReader ?? null,
        })
    }
  } else {
    checks["dense-grep-fastPath-mode"] = { pass: true, skipped: true, detail: { reason: "metadata.fastPath absent (pre-fast-path dist)" } }
  }

  const findInv = await invoke("glob", { pattern: "*.txt", limit: 5, follow: false }, dense, { label: "dense-find", timeoutMs: 5000, graceMs: 150 })
  const findFs = collectFs()
  const findLate = lateEvents(findFs, findInv.settledAt, 25, dense)
  const findOpenStarts = uniqueOpenPaths(findFs, dense)
  check(checks, "dense-find-limit5-no-body-reads",
    findInv.rawResult?.metadata?.complete === false && findInv.rawResult?.output?.length === 5 &&
    Number(findInv.rawResult?.metadata?.read ?? -1) === 0 &&
    findOpenStarts.length === 0 && Number(findInv.rawResult?.metadata?.visited ?? 9999) < 100,
    {
      outcome: outcome(findInv), uniqueOpenStarts: findOpenStarts.length,
      visited: findInv.rawResult?.metadata?.visited ?? null,
      spawns: spawnSummary(collectSpawns()), backend: backendMetadata(findInv),
    })
  check(checks, "dense-find-within-2s-and-no-late-reads",
    findInv.elapsedMs <= 2000 && findLate.starts.length === 0 && findLate.ends.length === 0,
    { elapsedMs: findInv.elapsedMs, lateStarts: findLate.starts.length, lateEnds: findLate.ends.length })
  const slots = await slotCheck()
  check(checks, "dense-slots-free", slots.supported ? slots.leaked === false : true, slots)
  return {
    checks, pass: checksAll(checks),
    observations: {
      grepElapsedMs: grepInv.elapsedMs, grepOpenStarts: grepOpenStarts.length,
      grepMetadataRead: grepInv.md?.read ?? null,
      grepFastPath, grepFastPathReader: grepInv.md?.fastPathReader ?? null,
      grepWorkerOpenStarts: grepWorkerOpenPaths.length,
      grepWorkerLstatEvents: grepWorkerEvents.filter(e => e.type === "lstat").length,
      grepWorkerRealpathEvents: grepWorkerEvents.filter(e => e.type === "realpath" || e.type === "realpath-native").length,
      findElapsedMs: findInv.elapsedMs, findVisited: findInv.rawResult?.metadata?.visited ?? null,
    },
  }
}

// ---------------------------------------------------------------------------
// Scenario 8: fault injection, no replay
// ---------------------------------------------------------------------------
async function scenarioNoReplay() {
  const checks = {}
  const root = caseDir("no-replay")
  const a = path.join(root, "a.txt")
  const b = path.join(root, "b.txt")
  const z = path.join(root, "z.txt")
  writeFileSync(a, "needle A\n")
  writeFileSync(b, "needle B\n")
  writeFileSync(z, "needle Z_LOCKED\n")
  setControl({})

  const lock = await lockExclusive(z)
  let lockedRun
  try {
    const direct = await tryOpen(z)
    check(checks, "midscan-locked-canary-control", direct.failed && direct.code === "EBUSY", direct)
    lockedRun = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "no-replay-locked", timeoutMs: 1500, graceMs: 150 })
  } finally {
    await lock.release()
  }
  const lockedFs = collectFs()
  const lockedSpawns = collectSpawns().filter(s => s.rg)
  const openCounts = new Map()
  for (const e of lockedFs) {
    if (e.type !== "open-start" || typeof e.path !== "string" || !underPath(e.path, root)) continue
    const k = normPath(e.path)
    openCounts.set(k, (openCounts.get(k) ?? 0) + 1)
  }
  const replayed = [...openCounts.entries()].filter(([, n]) => n > 1)
  const lockedSlots = await slotCheck()
  check(checks, "midscan-failure-visible-failed",
    !lockedRun.rawResult && lockedRun.md?.status === "failed" && lockedRun.md?.complete === false,
    outcome(lockedRun))
  check(checks, "midscan-failure-no-replay-opens-or-spawns",
    replayed.length === 0 && lockedSpawns.length === 1 && lockedSpawns.every(s => s.closed),
    {
      openCounts: Object.fromEntries(openCounts), replayed,
      spawns: spawnSummary(lockedSpawns), assertCalls: lockedRun.assertCalls,
    })
  check(checks, "midscan-failure-slots-free", lockedSlots.supported ? lockedSlots.leaked === false : true, lockedSlots)

  const normal = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "no-replay-after", timeoutMs: 1500, graceMs: 80 })
  check(checks, "midscan-failure-followup-works",
    normal.rawResult?.metadata?.complete === true && normal.rawResult?.metadata?.matches === 3,
    outcome(normal))

  setControl({ fakeRg: "fail-fast" })
  const failRun = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "no-replay-rg-fail", timeoutMs: 1000, graceMs: 150 })
  setControl({})
  const failFs = collectFs()
  const failSpawns = collectSpawns().filter(s => s.rg)
  const failOpenStarts = uniqueOpenPaths(failFs, root)
  const failSlots = await slotCheck()
  check(checks, "fake-rg-fail-visible-single-substituted-child",
    !failRun.rawResult && failRun.md?.status === "failed" &&
    failSpawns.length === 1 && failSpawns[0].substituted === "fail-fast" && failSpawns[0].closed === true,
    { outcome: outcome(failRun), spawns: spawnSummary(collectSpawns()) })
  check(checks, "fake-rg-fail-no-fallback-reads-or-replay",
    failOpenStarts.length === 0 && failRun.assertCalls.length === 0,
    { treeOpenStarts: failOpenStarts.length, assertCalls: failRun.assertCalls })
  check(checks, "fake-rg-fail-slots-free", failSlots.supported ? failSlots.leaked === false : true, failSlots)

  const afterFake = await invoke("grep", { pattern: "needle", literal: true, follow: false }, root, { label: "no-replay-fake-after", timeoutMs: 1500, graceMs: 80 })
  check(checks, "fake-rg-fail-followup-works",
    afterFake.rawResult?.metadata?.complete === true && afterFake.rawResult?.metadata?.matches === 3,
    outcome(afterFake))
  return { checks, pass: checksAll(checks) }
}

// ---------------------------------------------------------------------------
// Scenario 9: authorization wait timeout + late resolution
// ---------------------------------------------------------------------------
async function scenarioAuthorizationWait() {
  const checks = {}
  const root = caseDir("auth-wait-project")
  const outside = path.join(casesDir, "auth-wait-outside")
  mkdirSync(outside, { recursive: true })
  const secret = path.join(outside, "secret.txt")
  writeFileSync(secret, "needle AUTH_WAIT_SECRET\n")
  writeFileSync(path.join(root, "a.txt"), "needle AUTH_WAIT_OK\n")
  symlinkSync(outside, path.join(root, "link"), "junction")
  setControl({})
  const lock = await lockExclusive(secret)
  let lateResolve = null
  let pendingResolve
  const pending = new Promise(resolve => { pendingResolve = resolve })
  let authRun
  try {
    const direct = await tryOpen(secret)
    check(checks, "auth-outside-canary-control", direct.failed && direct.code === "EBUSY", direct)
    const assertFn = async raw => {
      if (raw?.action === "external_directory") {
        lateResolve = () => pendingResolve(true)
        return await pending
      }
      return true
    }
    authRun = await invoke("grep", { pattern: "needle", literal: true, follow: true }, root, {
      label: "auth-wait", timeoutMs: 250, assertFn, graceMs: 80,
    })
    // Resolve the late authorization only after the search has settled.
    const resolveFn = lateResolve
    if (resolveFn) resolveFn()
    await sleep(500)
  } finally {
    await lock.release()
  }
  const fs = collectFs()
  const spawns = collectSpawns().filter(s => s.rg)
  const slots = await slotCheck()
  const late = lateEvents(fs, authRun.settledAt, 25, outside)
  const outsideStarts = outsideAccessEvents(fs, outside)
  check(checks, "auth-wait-times-out-bounded",
    !authRun.rawResult && (authRun.md?.status === "timeout" || authRun.rawError?.kind === "timed_out") &&
    authRun.elapsedMs <= 250 + 2000,
    { outcome: outcome(authRun), elapsedMs: authRun.elapsedMs, backend: backendMetadata(authRun) })
  check(checks, "auth-wait-asked-once",
    externalRequests(authRun).length === 1,
    { externalRequests: externalRequests(authRun), allAssertCalls: authRun.assertCalls })
  check(checks, "auth-wait-late-resolution-zero-outside-read",
    outsideStarts.length === 0 && late.starts.length === 0 && late.ends.length === 0,
    {
      outsideStarts: outsideStarts.slice(0, 12).map(e => ({ type: e.type, path: e.path, tid: e.tid, t: e.t })),
      lateStarts: late.starts.length, lateEnds: late.ends.length,
    })
  check(checks, "auth-wait-no-replay-spawn-and-slots-free",
    spawns.length <= 1 && spawns.every(s => s.closed) && (slots.supported ? slots.leaked === false : true),
    { spawns: spawnSummary(spawns), slots })
  const after = await invoke("grep", { pattern: "needle", literal: true, follow: false, path: "a.txt" }, root, { label: "auth-wait-after", timeoutMs: 1500, graceMs: 60 })
  check(checks, "auth-wait-followup-unlinked-works",
    after.rawResult?.metadata?.complete === true && after.rawResult?.metadata?.matches === 1,
    outcome(after))
  return { checks, pass: checksAll(checks) }
}

// ---------------------------------------------------------------------------
// Scenario 10: instrumentation self-check in a worker_thread
//   - sync openSync/readSync/closeSync (+ lstatSync/realpathSync) metering
//   - slow-disk delay on sync open/read and on 'pi-forge:win-read' publish
//   - win-read channel relay from worker to guard read JSONL
//   - guard logging does not recurse / never opens its own log dir
// ---------------------------------------------------------------------------
async function scenarioWorkerInstrumentationSelfCheck() {
  const checks = {}
  const sdir = caseDir("worker-self")
  const syncFile = path.join(sdir, "wself-sync.txt")
  const body = "wself-sync-body-0123456789"
  writeFileSync(syncFile, body)
  const channelPath = path.join(sdir, "wself-channel.txt")
  setControl({ slow: { substring: "wself", delayMs: 120 } })
  clearLogs()
  const { Worker } = await import("node:worker_threads")
  const workerSource = [
    '"use strict";',
    'const { parentPort } = require("node:worker_threads");',
    'const fs = require("node:fs");',
    'const dc = require("node:diagnostics_channel");',
    'const file = process.env.GUARD_SELF_SYNC_FILE;',
    'const chanPath = process.env.GUARD_SELF_CHANNEL_PATH;',
    'const started = performance.now();',
    'const fd = fs.openSync(file, "r");',
    'const buf = Buffer.alloc(256);',
    'const n = fs.readSync(fd, buf, 0, buf.length, 0);',
    'fs.closeSync(fd);',
    'let lst = null;',
    'try { lst = fs.lstatSync(file); } catch {}',
    'let rp = null;',
    'try { rp = fs.realpathSync(file); } catch {}',
    'const ch = dc.channel("pi-forge:win-read");',
    'ch.publish({ type: "open-start", path: chanPath });',
    'ch.publish({ type: "open-end", path: chanPath, ok: true });',
    'ch.publish({ type: "read-start", path: chanPath });',
    'ch.publish({ type: "read-end", path: chanPath, ok: true, bytes: 7 });',
    'ch.publish({ type: "close", path: chanPath, ok: true });',
    'parentPort.postMessage({ n, text: buf.toString("utf8", 0, n), elapsedMs: performance.now() - started, lstat: !!lst, realpath: rp });',
  ].join("\n")
  const workerEnv = { ...process.env, GUARD_SELF_SYNC_FILE: syncFile, GUARD_SELF_CHANNEL_PATH: channelPath }
  const result = await Promise.race([
    new Promise((resolve, reject) => {
      const w = new Worker(workerSource, { eval: true, env: workerEnv })
      let msg
      w.on("message", m => { msg = m })
      w.on("error", reject)
      w.on("exit", code => resolve(msg ? { ...msg, exitCode: code } : { exitCode: code, missingMessage: true }))
    }),
    sleep(5000).then(() => ({ timeout: true })),
  ])
  await sleep(150)
  const ev = collectFs()
  setControl({})

  const syncOpenStart = eventsForPath(ev, syncFile, ["open-start"])
  const syncOpenEnd = eventsForPath(ev, syncFile, ["open-end"])
  const syncReadStart = eventsForPath(ev, syncFile, ["read-start"])
  const syncReadEnd = eventsForPath(ev, syncFile, ["read-end"])
  const syncClose = eventsForPath(ev, syncFile, ["close"])
  const syncLstat = eventsForPath(ev, syncFile, ["lstat"])
  const syncRealpath = eventsForPath(ev, syncFile, ["realpath", "realpath-native"])
  const syncSlow = eventsForPath(ev, syncFile, ["slow-delay"])

  const chanOpenStart = eventsForPath(ev, channelPath, ["open-start"])
  const chanOpenEnd = eventsForPath(ev, channelPath, ["open-end"])
  const chanReadStart = eventsForPath(ev, channelPath, ["read-start"])
  const chanReadEnd = eventsForPath(ev, channelPath, ["read-end"])
  const chanClose = eventsForPath(ev, channelPath, ["close"])
  const chanSlow = eventsForPath(ev, channelPath, ["slow-delay"])

  const logDirEvents = ev.filter(e => typeof e.path === "string" && underPath(e.path, logDir))
  const nonMain = list => list.every(e => e.tid !== 0 && e.pid === process.pid)

  check(checks, "selfcheck-worker-ran",
    !result.timeout && result.n === body.length && result.text === body && result.lstat === true && typeof result.realpath === "string",
    result)
  check(checks, "selfcheck-worker-sync-open-read-close-metered",
    syncOpenStart.length === 1 && syncOpenEnd.length === 1 && syncOpenEnd[0].ok === true &&
    syncReadStart.length === 1 && syncReadEnd.length === 1 && syncReadEnd[0].bytesRead === body.length &&
    syncClose.length === 1 &&
    syncOpenStart[0].sync === true && syncReadStart[0].sync === true && syncClose[0].sync === true &&
    nonMain([...syncOpenStart, ...syncOpenEnd, ...syncReadStart, ...syncReadEnd, ...syncClose]),
    {
      openStarts: syncOpenStart.length, openEnds: syncOpenEnd.length,
      readStarts: syncReadStart.length, readEnds: syncReadEnd.length, close: syncClose.length,
      bytesRead: syncReadEnd[0]?.bytesRead ?? null, threads: [...new Set(ev.map(e => e.tid))],
      sample: [...syncOpenStart, ...syncReadStart, ...syncReadEnd, ...syncClose].map(e => ({ type: e.type, tid: e.tid, sync: !!e.sync, ok: e.ok, fd: e.fd, bytesRead: e.bytesRead })),
    })
  check(checks, "selfcheck-worker-sync-metadata-metered",
    syncLstat.length >= 1 && syncRealpath.length >= 1 && nonMain([...syncLstat, ...syncRealpath]),
    {
      lstat: syncLstat.length, realpath: syncRealpath.length,
      lstatTids: [...new Set(syncLstat.map(e => e.tid))],
      realpathTids: [...new Set(syncRealpath.map(e => e.tid))],
    })
  check(checks, "selfcheck-win-read-channel-metered-in-worker",
    chanOpenStart.length === 1 && chanOpenEnd.length === 1 &&
    chanReadStart.length === 1 && chanReadEnd.length === 1 && chanReadEnd[0].bytes === 7 &&
    chanClose.length === 1 &&
    nonMain([...chanOpenStart, ...chanOpenEnd, ...chanReadStart, ...chanReadEnd, ...chanClose]) &&
    [...chanOpenStart, ...chanOpenEnd, ...chanReadStart, ...chanReadEnd, ...chanClose].every(e => e.source === "win-read-channel"),
    {
      counts: { openStart: chanOpenStart.length, openEnd: chanOpenEnd.length, readStart: chanReadStart.length, readEnd: chanReadEnd.length, close: chanClose.length },
      bytes: chanReadEnd[0]?.bytes ?? null,
      tids: [...new Set([...chanOpenStart, ...chanOpenEnd, ...chanReadStart, ...chanReadEnd, ...chanClose].map(e => e.tid))],
      sources: [...new Set([...chanOpenStart, ...chanReadStart].map(e => e.source))],
    })
  const syncReadMs = syncReadEnd[0] && syncReadStart[0] ? syncReadEnd[0].t - syncReadStart[0].t : 0
  const chanReadMs = chanReadEnd[0] && chanReadStart[0] ? chanReadEnd[0].t - chanReadStart[0].t : 0
  check(checks, "selfcheck-worker-slow-disk-applied-sync-and-channel",
    syncSlow.length >= 1 && chanSlow.length >= 1 &&
    syncReadMs >= 100 && chanReadMs >= 100 &&
    typeof result.elapsedMs === "number" && result.elapsedMs >= 300 && result.elapsedMs <= 3000,
    {
      syncSlowEvents: syncSlow.length, channelSlowEvents: chanSlow.length,
      syncReadMs: Math.round(syncReadMs), channelReadMs: Math.round(chanReadMs),
      workerElapsedMs: typeof result.elapsedMs === "number" ? Math.round(result.elapsedMs) : null,
      delayMs: 120,
    })
  check(checks, "selfcheck-logging-does-not-recurse-or-touch-log-dir",
    logDirEvents.length === 0 && ev.length <= 60 &&
    syncOpenStart.length === 1 && chanOpenStart.length === 1,
    {
      eventsUnderLogDir: logDirEvents.length,
      totalReadEvents: ev.length,
      syncOpenStarts: syncOpenStart.length,
      channelOpenStarts: chanOpenStart.length,
      note: "any fs event under the guard log dir would mean logging recursed into patched fs",
    })

  return {
    checks, pass: checksAll(checks),
    observations: {
      workerElapsedMs: typeof result.elapsedMs === "number" ? Math.round(result.elapsedMs) : null,
      syncReadMs: Math.round(syncReadMs), channelReadMs: Math.round(chanReadMs),
      totalReadEvents: ev.length, threads: [...new Set(ev.map(e => e.tid))],
    },
  }
}

// ---------------------------------------------------------------------------
// Suite orchestration
// ---------------------------------------------------------------------------
const environment = {
  platform: process.platform,
  osRelease: (await import("node:os")).release(),
  node: process.version,
  mode: modeId,
  piForgeSearchFast: process.env.PI_FORGE_SEARCH_FAST ?? null,
  rg: (() => {
    const r = spawnSync("rg", ["--version"], { encoding: "utf8" })
    return r.status === 0 ? (r.stdout || "").split(/\r?\n/)[0] : null
  })(),
  powershell: (() => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], { encoding: "utf8" })
    return r.status === 0 ? (r.stdout || "").trim() : null
  })(),
  cwd: process.cwd(),
}
log("dist", distSpec.entry)
log("env", JSON.stringify({ node: environment.node, rg: environment.rg, powershell: environment.powershell, fast: environment.piForgeSearchFast }))

const scenarioFns = [
  ["canary-read-instrumentation", scenarioCanary],
  ["external-link-and-hardlink", scenarioLinksAndHardlinks],
  ["rg-argv-stdin", scenarioRgArgvStdin],
  ["rg-empty-output-stall", scenarioEmptyOutputStall],
  ["queue-and-pre-cancel", scenarioQueueAndPreCancel],
  ["slow-disk-cancel-late-read", scenarioSlowDisk],
  ["dense-early-stop", scenarioDenseEarlyStop],
  ["no-replay-faults", scenarioNoReplay],
  ["authorization-wait-timeout", scenarioAuthorizationWait],
  ["worker-sync-and-channel-selfcheck", scenarioWorkerInstrumentationSelfCheck],
]

const scenarios = {}
for (const [name, fn] of scenarioFns) {
  setControl({})
  clearLogs()
  try {
    const data = await fn()
    scenarios[name] = data
    const failed = Object.entries(data.checks || {}).filter(([, c]) => !c.pass && !c.skipped).map(([k]) => k)
    log(`${name}: ${data.pass ? "PASS" : "FAIL"}${failed.length ? " (" + failed.join(", ") + ")" : ""}`)
  } catch (error) {
    const data = { checks: { "scenario-crashed": { pass: false, detail: String(error?.stack || error) } }, pass: false }
    scenarios[name] = data
    log(`${name}: CRASH ${String(error?.stack || error)}`)
  }
}

const partial = {
  mode: modeId,
  environment,
  scenarios,
  fastPathSeen: [...fastPathSeen],
  engineSeen: [...engineSeen],
}
writeFileSync(resultFile, JSON.stringify(partial, null, 2) + "\n")
log("wrote partial", resultFile)
