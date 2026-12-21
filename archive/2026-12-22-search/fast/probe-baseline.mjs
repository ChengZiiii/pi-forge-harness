// Probe for accelerate-native-project-search fast path (task 2.1/2.5).
// Measures the CURRENT 0.5.0-wired traversal with instrumented seams to show
// where time and fs operations go on ordinary 500 / 10000-file trees.
// Data lives under the OS temp dir; only the JSON evidence stays in archive.
import { lstat, opendir, realpath, open } from "node:fs/promises"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, "../../..")
const dist = path.join(repo, "dist/forge/tools")
const mod = (name) => pathToFileURL(path.join(dist, name)).href
const { authorizedSearch, SearchStopped } = await import(mod("search-authorized.js"))
const { readBounded } = await import(mod("search-engine.js"))
const { resolveRgBinaryAsync } = await import(mod("search-core.js"))
const { SearchSession } = await import(mod("search-session.js"))
const { SearchResults, SearchLimit } = await import(mod("search-results.js"))
const { JsGrepEngine } = await import(mod("search-worker.js"))
const { MAX_FILE_BYTES } = await import(mod("search-js.js"))

const base = path.join(os.tmpdir(), "pi-forge-search-fast-probe")
const NO_HIT = "ZZZ_FAST_PROBE_NO_HIT_TOKEN"
const needleFile = (i) => {
  if (i % 10 === 0) return `index=${String(i).padStart(6, "0")} token=FAST_PROBE_NEEDLE\n`
  return `index=${String(i).padStart(6, "0")}\n`
}

function buildTree(count) {
  const root = path.join(base, `tree-${count}`)
  if (existsSync(root)) return root
  const tree = path.join(root, "tree")
  mkdirSync(tree, { recursive: true })
  let lastDir = -1
  for (let i = 0; i < count; i++) {
    const d = Math.floor(i / 100)
    if (d !== lastDir) { mkdirSync(path.join(tree, `d${d}`), { recursive: true }); lastDir = d }
    const content = path.join(tree, `d${d}`, `file-${String(i).padStart(5, "0")}.txt`)
    writeFileSync(content, Buffer.from(needleFile(i) + "x".repeat(1024 - Buffer.byteLength(needleFile(i))), "utf8"))
  }
  const home = path.join(base, "home")
  mkdirSync(home, { recursive: true })
  return root
}

const counters = () => ({ stat: { n: 0, ms: 0 }, realpath: { n: 0, ms: 0 }, list: { n: 0, ms: 0, entries: 0 }, read: { n: 0, ms: 0, bytes: 0 } })
let c = counters()
const timed = (bucket, fn) => async (...args) => {
  const t0 = performance.now()
  try { return await fn(...args) } finally { c[bucket].n++; c[bucket].ms += performance.now() - t0 }
}

async function runOne(root, kind, input, engine) {
  const started = performance.now()
  const timeoutMs = 30_000
  const controller = new AbortController()
  const { signal } = controller
  const check = () => {
    if (!(performance.now() - started < timeoutMs)) controller.abort(new SearchStopped("timed_out"))
    signal.throwIfAborted()
  }
  const js = new JsGrepEngine()
  const results = new SearchResults(kind, input, root)
  let rg
  const assert = async () => {}
  const tStat = timed("stat", async (p) => {
    const info = await lstat(p, { bigint: true })
    return { dev: info.dev, ino: info.ino, size: Number(info.size), isFile: () => info.isFile(), isDirectory: () => info.isDirectory(), isSymbolicLink: () => info.isSymbolicLink() }
  })
  const tReal = timed("realpath", async (p) => await realpath(p))
  const tList = (p) => (async function* () {
    const t0 = performance.now()
    c.list.n++
    try {
      check()
      const dir = await opendir(p, { bufferSize: 32 })
      try {
        while (true) { check(); const e = await dir.read(); if (!e) break; c.list.entries++; yield e.name }
      } finally { await dir.close() }
    } finally { c.list.ms += performance.now() - t0 }
  })()
  const tRead = async (p, info) => {
    const t0 = performance.now()
    try {
      const buf = await readBounded({ open, realpath }, p, MAX_FILE_BYTES, info, check)
      c.read.bytes += buf.length
      return buf
    } finally { c.read.n++; c.read.ms += performance.now() - t0 }
  }
  const binary = kind === "grep" && engine !== "builtin-js" && await resolveRgBinaryAsync()
  let engineName = "builtin-js"
  if (binary && binary.ok) {
    engineName = "ripgrep"
    rg = new SearchSession(binary.binary, input, js)
    await rg.scan([Buffer.alloc(0)], () => { throw new Error("Invalid ripgrep probe") }, () => {})
  } else if (kind === "grep" && !input.literal) new RegExp(input.pattern, "u")
  const t0c = performance.now()
  try {
  await authorizedSearch(kind, input, { sessionID: "pi", agent: "pi", messageID: "probe", id: "probe" }, root, root, {
    realpath: tReal,
    stat: tStat,
    list: tList,
    read: tRead,
    assert, check, signal, matcher: js,
    async grep(files, remaining, emit, complete) {
      check()
      if (rg) return rg.scan(files, emit, complete)
      for (const [i, bytes] of files.entries()) {
        check()
        const rows = await js.run(bytes, { ...input, limit: remaining() }, { signal })
        for (const row of rows) emit(i, row)
        complete()
      }
    },
    globalIgnore: { home: process.env.USERPROFILE ?? "", xdg: process.env.XDG_CONFIG_HOME },
  }, results)
  } catch (e) { if (!(e instanceof SearchLimit)) throw e }
  try { await rg?.finish() } catch { /* limit stop */ }
  const wall = performance.now() - t0c
  const res = results.result(engineName, started, timeoutMs)
  await js.terminate()
  await rg?.stop()
  controller.abort()
  return { wallMs: Math.round(wall * 10) / 10, totalMs: Math.round((performance.now() - started) * 10) / 10, metadata: { matches: res.metadata.matches, complete: res.metadata.complete, visited: res.metadata.visited, read: res.metadata.read, scanned: res.metadata.scanned, skipped: res.metadata.skipped, engine: res.metadata.engine } }
}

const home = mkdtempSync(path.join(os.tmpdir(), "fast-probe-home-"))
process.env.USERPROFILE = home
process.env.HOME = home
process.env.XDG_CONFIG_HOME = path.join(home, ".config")

const out = { at: new Date().toISOString(), node: process.version, platform: process.platform, cases: {} }
for (const count of [500, 10000]) {
  const root = buildTree(count)
  for (const engine of ["auto", "builtin-js"]) {
    for (const query of [
      { id: "no-hit", input: { pattern: NO_HIT, literal: true, follow: false } },
      { id: "dense-limit-5", input: { pattern: "FAST_PROBE_NEEDLE", literal: true, follow: false, limit: 5 } },
    ]) {
      // one warmup then one measured for this probe
      c = counters()
      await runOne(root, "grep", query.input, engine)
      c = counters()
      const r = await runOne(root, "grep", query.input, engine)
      out.cases[`${count}:${engine}:${query.id}`] = { ...r, fs: JSON.parse(JSON.stringify(c)) }
      console.log(`${count} ${engine} ${query.id}:`, JSON.stringify({ wall: r.wallMs, fs: c }))
    }
  }
}
// rg --files control (enumeration only) for comparison
for (const count of [500, 10000]) {
  const root = buildTree(count)
  const { spawnSync } = await import("node:child_process")
  const t0 = performance.now()
  const r = spawnSync("rg", ["--no-config", "--files", "--hidden", "--follow", "--glob", "**/*.txt", ".", "--glob", "!**/.git/**"], { cwd: root, encoding: "utf8", timeout: 30000 })
  out.cases[`${count}:rg-files`] = { wallMs: Math.round((performance.now() - t0) * 10) / 10, status: r.status, lines: (r.stdout || "").split("\n").filter(Boolean).length }
}
const evidence = path.join(here, "probe-baseline.json")
writeFileSync(evidence, JSON.stringify(out, null, 2) + "\n")
console.log(`wrote ${evidence}`)
rmSync(base, { recursive: true, force: true, maxRetries: 5 })
rmSync(home, { recursive: true, force: true, maxRetries: 5 })
