// Pool probe: 4 resident workers, each gets 1/4 of a 16-file batch in ONE
// message; hybrid read (fs.promises open/read/close + sync fstat/realpath).
import { Worker } from "node:worker_threads"
import { lstatSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const base = path.join(os.tmpdir(), "pi-forge-search-fast-pool")
const root = path.join(base, "tree")
const COUNT = Number(process.env.COUNT || 2000)
const MAX = 8 * 1024 * 1024
if (!existsSync(root)) {
  for (let i = 0; i < COUNT; i++) {
    const d = path.join(root, `d${Math.floor(i / 100)}`)
    if (i % 100 === 0) mkdirSync(d, { recursive: true })
    writeFileSync(path.join(d, `file-${String(i).padStart(5, "0")}.txt`), Buffer.alloc(1024, 97))
  }
}
const files = []
for (const dir of readdirSync(root)) for (const name of readdirSync(path.join(root, dir))) files.push(path.join(root, dir, name))
const byPath = new Map()
for (const f of files) { const s = lstatSync(f, { bigint: true }); byPath.set(f, { path: f, ino: String(s.ino), dev: String(s.dev) }) }
const items = files.map(f => byPath.get(f))

const WORKER_SRC = `
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
parentPort.on("message", async (msg) => {
  const seq = msg.seq;
  try {
    if (msg.kind === "ping") { parentPort.postMessage({ seq, ok: true }); return; }
    if (msg.cancel && Atomics.load(msg.cancel, 0) !== 0) { parentPort.postMessage({ seq, ok: true, out: [], cancelled: true }); return; }
    const out = await Promise.all(msg.items.map(async (item) => {
      try {
        const p = item.path;
        if (msg.cancel && Atomics.load(msg.cancel, 0) !== 0) return { cancelled: true };
        const fd = await fsp.open(p, "r");
        try {
          if (msg.cancel && Atomics.load(msg.cancel, 0) !== 0) return { cancelled: true };
          const before = fs.fstatSync(fd.fd, { bigint: true });
          const initial = fs.realpathSync(p);
          if (!before.isFile() || initial !== p || (item.ino !== undefined && (String(before.ino) !== item.ino || String(before.dev) !== item.dev))) throw new Error("Search target changed before read");
          if (before.size > msg.max) return { oversized: true };
          const buf = Buffer.allocUnsafe(Number(before.size) + 1);
          let total = 0;
          for (;;) {
            if (msg.cancel && Atomics.load(msg.cancel, 0) !== 0) return { cancelled: true };
            const r = await fd.read(buf, total, buf.length - total, total);
            if (r.bytesRead <= 0) break;
            total += r.bytesRead;
            if (total >= buf.length) break;
          }
          const after = fs.fstatSync(fd.fd, { bigint: true });
          const final = fs.realpathSync(p);
          if (after.size > msg.max) return { oversized: true };
          if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || final !== p) throw new Error("Search target changed");
          return { bytes: total };
        } finally { await fd.close(); }
      } catch (e) { return { error: e && e.message ? e.message : String(e) }; }
    }));
    parentPort.postMessage({ seq, ok: true, out });
  } catch (e) { parentPort.postMessage({ seq, ok: false, error: e && e.message ? e.message : String(e) }); }
});
`

class Pool {
  constructor(size) {
    this.size = size
    this.workers = []
    this.pending = new Map()
    this.seq = 0
    this.busy = []
    this.waiters = []
    this.cancels = new Map()
  }
  async start() {
    const started = performance.now()
    this.workers = await Promise.all(Array.from({ length: this.size }, () => new Promise((resolve, reject) => {
      const w = new Worker(WORKER_SRC, { eval: true, execArgv: process.execArgv.filter(a => !a.startsWith("--input-type")) })
      w.unref()
      w.once("error", reject)
      w.on("message", m => {
        if (m.seq === -1) { resolve(w); return }
        const p = this.pending.get(m.seq); if (!p) return; this.pending.delete(m.seq); m.ok ? p.resolve(m) : p.reject(new Error(m.error))
      })
      w.on("online", () => { w.postMessage({ seq: -1, kind: "ping" }) })
    })))
    this.pingMs = performance.now() - started
    for (const w of this.workers) w.removeAllListeners("message")
    for (const w of this.workers) w.on("message", m => {
      const p = this.pending.get(m.seq); if (!p) return; this.pending.delete(m.seq); m.ok ? p.resolve(m) : p.reject(new Error(m.error))
    })
  }
  call(worker, msg) {
    return new Promise((resolve, reject) => {
      const s = ++this.seq
      this.pending.set(s, { resolve, reject })
      worker.postMessage({ seq: s, ...msg })
    })
  }
  async acquire() {
    for (let i = 0; i < this.workers.length; i++) {
      if (!this.busy[i]) { this.busy[i] = true; return i }
    }
    return new Promise(resolve => this.waiters.push(resolve))
  }
  release(i) {
    this.busy[i] = false
    const w = this.waiters.shift(); if (w) { this.busy[i] = true; w(i) }
  }
  async readBatch(batch) {
    const chunks = Array.from({ length: this.size }, (_, i) => batch.slice(i, batch.length).filter((_, j) => j % this.size === i))
    const results = new Array(batch.length)
    await Promise.all(chunks.map(async (chunk, wi) => {
      if (!chunk.length) return
      const idx = await this.acquire()
      try {
        const r = await this.call(this.workers[idx], { kind: "read", items: chunk, max: MAX })
        if (r.out.some(x => x.error)) throw new Error(r.out.find(x => x.error).error)
        chunk.forEach((item, k) => results[batch.indexOf(item)] = r.out[k])
      } finally { this.release(idx) }
    }))
    return results
  }
  async stop() { await Promise.all(this.workers.map(w => w.terminate())) }
}

async function run(size) {
  const pool = new Pool(size)
  await pool.start()
  const batches = []
  for (let i = 0; i < items.length; i += 16) batches.push(items.slice(i, i + 16))
  const t = performance.now()
  for (const b of batches) await pool.readBatch(b)
  const ms = performance.now() - t
  const startup = pool.pingMs
  await pool.stop()
  return { size, startupMs: Math.round(startup * 10) / 10, readMs: Math.round(ms * 10) / 10 }
}

const results = []
for (const size of [1, 2, 4]) {
  const r = await run(size)
  results.push(r)
  console.log(JSON.stringify(r))
}
writeFileSync(path.join(here, `probe-pool-${COUNT}.json`), JSON.stringify({ count: COUNT, node: process.version, results }, null, 2) + "\n")
rmSync(base, { recursive: true, force: true, maxRetries: 5 })
