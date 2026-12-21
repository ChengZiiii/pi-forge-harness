// Micro-probe comparing candidate fast-path primitives on 2000 x 1KiB files.
// (a) opendir loop vs worker readdirSync
// (b) async lstat batches vs worker sync lstat batches
// (c) strict readBounded-equivalent reads: main async, worker sync, worker hybrid
// (d) worker startup cost
import { Worker } from "node:worker_threads"
import { lstat, opendir, realpath, open } from "node:fs/promises"
import { lstatSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const base = path.join(os.tmpdir(), "pi-forge-search-fast-micro")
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
for (const dir of readdirSync(root)) {
  const full = path.join(root, dir)
  for (const name of readdirSync(full)) files.push(path.join(full, name))
}
const expected = files.map(f => { const s = lstatSync(f, { bigint: true }); return { path: f, ino: s.ino, dev: s.dev, size: Number(s.size) } })

const WORKER_SRC = `
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
parentPort.on("message", async (msg) => {
  const seq = msg.seq;
  try {
    if (msg.kind === "ping") { parentPort.postMessage({ seq, ok: true }); return; }
    if (msg.kind === "list") {
      const entries = fs.readdirSync(msg.path);
      parentPort.postMessage({ seq, ok: true, entries });
      return;
    }
    if (msg.kind === "statSync") {
      const out = [];
      for (const p of msg.paths) {
        try {
          const s = fs.lstatSync(p, { bigint: true });
          out.push({ dev: String(s.dev), ino: String(s.ino), size: Number(s.size), isFile: s.isFile(), isDirectory: s.isDirectory(), isSymbolicLink: s.isSymbolicLink() });
        } catch (e) { out.push({ error: e && e.code ? e.code : String(e) }); }
      }
      parentPort.postMessage({ seq, ok: true, out });
      return;
    }
    if (msg.kind === "statAsync") {
      const out = await Promise.all(msg.paths.map(async (p) => {
        try {
          const s = await fsp.lstat(p, { bigint: true });
          return { dev: String(s.dev), ino: String(s.ino), size: Number(s.size), isFile: s.isFile(), isDirectory: s.isDirectory(), isSymbolicLink: s.isSymbolicLink() };
        } catch (e) { return { error: e && e.code ? e.code : String(e) }; }
      }));
      parentPort.postMessage({ seq, ok: true, out });
      return;
    }
    if (msg.kind === "readSync") {
      const out = [];
      for (const item of msg.items) {
        try {
          const p = item.path;
          const fd = fs.openSync(p, "r");
          try {
            const before = fs.fstatSync(fd, { bigint: true });
            const initial = fs.realpathSync(p);
            if (!before.isFile() || initial !== p || (item.ino !== undefined && (String(before.ino) !== item.ino || String(before.dev) !== item.dev))) throw new Error("changed before read");
            if (before.size > msg.max) { out.push({ oversized: true }); continue; }
            const buf = Buffer.allocUnsafe(Number(before.size) + 1);
            let total = 0;
            for (;;) {
              const n = fs.readSync(fd, buf, total, buf.length - total, total);
              if (n <= 0) break;
              total += n;
              if (total >= buf.length) break;
            }
            const after = fs.fstatSync(fd, { bigint: true });
            const final = fs.realpathSync(p);
            if (after.size > msg.max) { out.push({ oversized: true }); continue; }
            if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || final !== p) throw new Error("changed");
            out.push({ bytes: total });
          } finally { fs.closeSync(fd); }
        } catch (e) { out.push({ error: e && e.message ? e.message : String(e) }); }
      }
      parentPort.postMessage({ seq, ok: true, out });
      return;
    }
    if (msg.kind === "readHybrid") {
      const out = await Promise.all(msg.items.map(async (item) => {
        try {
          const p = item.path;
          const fd = await fsp.open(p, "r");
          try {
            const before = fs.fstatSync(fd.fd, { bigint: true });
            const initial = fs.realpathSync(p);
            if (!before.isFile() || initial !== p || (item.ino !== undefined && (String(before.ino) !== item.ino || String(before.dev) !== item.dev))) throw new Error("changed before read");
            if (before.size > msg.max) return { oversized: true };
            const buf = Buffer.allocUnsafe(Number(before.size) + 1);
            let total = 0;
            for (;;) {
              const r = await fd.read(buf, total, buf.length - total, total);
              if (r.bytesRead <= 0) break;
              total += r.bytesRead;
              if (total >= buf.length) break;
            }
            const after = fs.fstatSync(fd.fd, { bigint: true });
            const final = fs.realpathSync(p);
            if (after.size > msg.max) return { oversized: true };
            if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || final !== p) throw new Error("changed");
            return { bytes: total };
          } finally { await fd.close(); }
        } catch (e) { return { error: e && e.message ? e.message : String(e) }; }
      }));
      parentPort.postMessage({ seq, ok: true, out });
      return;
    }
    if (msg.kind === "readAsync") {
      const out = await Promise.all(msg.items.map(async (item) => {
        try {
          const p = item.path;
          const fd = await fsp.open(p, "r");
          try {
            const before = await fd.stat({ bigint: true });
            const initial = await fsp.realpath(p);
            if (!before.isFile() || initial !== p || (item.ino !== undefined && (String(before.ino) !== item.ino || String(before.dev) !== item.dev))) throw new Error("changed before read");
            if (before.size > msg.max) return { oversized: true };
            const buf = Buffer.allocUnsafe(Number(before.size) + 1);
            let total = 0;
            for (;;) {
              const r = await fd.read(buf, total, buf.length - total, total);
              if (r.bytesRead <= 0) break;
              total += r.bytesRead;
              if (total >= buf.length) break;
            }
            const after = await fd.stat({ bigint: true });
            const final = await fsp.realpath(p);
            if (after.size > msg.max) return { oversized: true };
            if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || final !== p) throw new Error("changed");
            return { bytes: total };
          } finally { await fd.close(); }
        } catch (e) { return { error: e && e.message ? e.message : String(e) }; }
      }));
      parentPort.postMessage({ seq, ok: true, out });
      return;
    }
  } catch (e) {
    parentPort.postMessage({ seq, ok: false, error: e && e.message ? e.message : String(e) });
  }
});
`

const worker = new Worker(WORKER_SRC, { eval: true })
worker.unref()
let seq = 0
const pending = new Map()
worker.on("message", (m) => { const p = pending.get(m.seq); if (!p) return; pending.delete(m.seq); m.ok ? p.resolve(m) : p.reject(new Error(m.error)) })
const call = (msg) => new Promise((resolve, reject) => { const s = ++seq; pending.set(s, { resolve, reject }); worker.postMessage({ seq: s, ...msg }) })

const t0 = performance.now()
await call({ kind: "ping" })
const startupMs = performance.now() - t0

async function time(name, fn) {
  const s = performance.now()
  const r = await fn()
  const ms = performance.now() - s
  return { name, ms: Math.round(ms * 10) / 10, r }
}

const results = []
results.push({ name: "worker-startup-ping", ms: Math.round(startupMs * 10) / 10 })

// list all dirs
const dirs = readdirSync(root).map(d => path.join(root, d))
results.push(await time("list-opendir", async () => {
  let n = 0
  for (const d of dirs) {
    const dir = await opendir(d, { bufferSize: 32 })
    try { while (true) { const e = await dir.read(); if (!e) break; n++ } } finally { await dir.close() }
  }
  return n
}))
results.push(await time("list-readdir-sync-main", async () => {
  let n = 0
  for (const d of dirs) n += readdirSync(d).length
  return n
}))
results.push(await time("list-readdir-worker", async () => {
  let n = 0
  for (const d of dirs) n += (await call({ kind: "list", path: d })).entries.length
  return n
}))

// stat batches of 32
for (const size of [32, 128]) {
  const batches = []
  for (let i = 0; i < files.length; i += size) batches.push(files.slice(i, i + size))
  results.push(await time(`stat-main-async-b${size}`, async () => {
    let n = 0
    for (const b of batches) await Promise.all(b.map(p => lstat(p, { bigint: true })))
    return files.length
  }))
  results.push(await time(`stat-worker-sync-b${size}`, async () => {
    let n = 0
    for (const b of batches) { const r = await call({ kind: "statSync", paths: b }); n += r.out.length }
    return files.length
  }))
  results.push(await time(`stat-worker-async-b${size}`, async () => {
    for (const b of batches) await call({ kind: "statAsync", paths: b })
    return files.length
  }))
}

// read batches of 16
const items = expected.map(e => ({ path: e.path, ino: String(e.ino), dev: String(e.dev) }))
for (const size of [16, 32, 64]) {
  const batches = []
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size))
  results.push(await time(`read-worker-sync-b${size}`, async () => {
    let n = 0
    for (const b of batches) { const r = await call({ kind: "readSync", items: b, max: MAX }); n += r.out.length }
    return n
  }))
  results.push(await time(`read-worker-hybrid-b${size}`, async () => {
    let n = 0
    for (const b of batches) { const r = await call({ kind: "readHybrid", items: b, max: MAX }); n += r.out.length }
    return n
  }))
  results.push(await time(`read-worker-async-b${size}`, async () => {
    let n = 0
    for (const b of batches) { const r = await call({ kind: "readAsync", items: b, max: MAX }); n += r.out.length }
    return n
  }))
}
// baseline main readBounded (batch 16 with Promise.all)
{
  const batches = []
  for (let i = 0; i < files.length; i += 16) batches.push(files.slice(i, i + 16))
  results.push(await time("read-main-readBounded-b16", async () => {
    let n = 0
    for (const b of batches) {
      await Promise.all(b.map(async (p) => {
        const fd = await open(p, "r")
        try {
          const before = await fd.stat({ bigint: true })
          const initial = await realpath(p)
          if (!before.isFile() || initial !== p) throw new Error("before")
          const buf = Buffer.allocUnsafe(Number(before.size) + 1)
          let total = 0
          for (;;) { const r = await fd.read(buf, total, buf.length - total, total); if (r.bytesRead <= 0) break; total += r.bytesRead; if (total >= buf.length) break }
          const after = await fd.stat({ bigint: true })
          const final = await realpath(p)
          if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || final !== p) throw new Error("after")
          n++
        } finally { await fd.close() }
      }))
    }
    return n
  }))
}
console.log(JSON.stringify({ count: COUNT, startupMs, node: process.version, platform: process.platform, results }, null, 2))
writeFileSync(path.join(here, `probe-micro-${COUNT}.json`), JSON.stringify({ count: COUNT, startupMs, node: process.version, platform: process.platform, results }, null, 2) + "\n")
await worker.terminate()
rmSync(base, { recursive: true, force: true, maxRetries: 5 })
