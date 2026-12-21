// Component probe for the fast read protocol on COUNT distinct 1KiB files.
import { Worker } from "node:worker_threads"
import { lstat, realpath, open } from "node:fs/promises"
import { closeSync, fstatSync, lstatSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const base = path.join(os.tmpdir(), "pi-forge-search-fast-comp")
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
const expected = files.map(f => { const s = lstatSync(f, { bigint: true }); return { path: f, ino: String(s.ino), dev: String(s.dev), size: Number(s.size) } })
const byPath = new Map(expected.map(e => [e.path, e]))

const WORKER_SRC = `
const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
function syncCheck(p, expected, max) {
  const before = fs.fstatSync(expected.fd, { bigint: true });
  const initial = fs.realpathSync(p);
  if (!before.isFile() || initial !== p || (expected.ino !== undefined && (String(before.ino) !== expected.ino || String(before.dev) !== expected.dev))) throw new Error("changed before read");
  return { beforeSize: Number(before.size), oversized: before.size > max, ino: String(before.ino), dev: String(before.dev) };
}
function syncAfter(p, before, total, expected, max) {
  const after = fs.fstatSync(expected.fd, { bigint: true });
  const final = fs.realpathSync(p);
  if (after.size > max) return true;
  if (total !== before.beforeSize || String(after.ino) !== before.ino || String(after.dev) !== before.dev || Number(after.size) !== before.beforeSize || final !== p) throw new Error("changed");
  return false;
}
parentPort.on("message", async (msg) => {
  const seq = msg.seq;
  try {
    if (msg.kind === "ping") { parentPort.postMessage({ seq, ok: true }); return; }
    if (msg.kind === "beforeMany") {
      const out = [];
      for (const item of msg.items) {
        try { out.push(syncCheck(item.path, item, msg.max)); }
        catch (e) { out.push({ error: e && e.message ? e.message : String(e) }); }
      }
      parentPort.postMessage({ seq, ok: true, out }); return;
    }
    if (msg.kind === "afterMany") {
      const out = [];
      for (const item of msg.items) {
        try { out.push({ oversized: syncAfter(item.path, item.before, item.total, item, msg.max) }); }
        catch (e) { out.push({ error: e && e.message ? e.message : String(e) }); }
      }
      parentPort.postMessage({ seq, ok: true, out }); return;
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
            for (;;) { const r = await fd.read(buf, total, buf.length - total, total); if (r.bytesRead <= 0) break; total += r.bytesRead; if (total >= buf.length) break; }
            const after = fs.fstatSync(fd.fd, { bigint: true });
            const final = fs.realpathSync(p);
            if (after.size > msg.max) return { oversized: true };
            if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || final !== p) throw new Error("changed");
            return { bytes: total };
          } finally { await fd.close(); }
        } catch (e) { return { error: e && e.message ? e.message : String(e) }; }
      }));
      parentPort.postMessage({ seq, ok: true, out }); return;
    }
  } catch (e) { parentPort.postMessage({ seq, ok: false, error: e && e.message ? e.message : String(e) }); }
});
`
const worker = new Worker(WORKER_SRC, { eval: true }); worker.unref()
let seq = 0; const pending = new Map()
worker.on("message", m => { const p = pending.get(m.seq); if (!p) return; pending.delete(m.seq); m.ok ? p.resolve(m) : p.reject(new Error(m.error)) })
const call = msg => new Promise((resolve, reject) => { const s = ++seq; pending.set(s, { resolve, reject }); worker.postMessage({ seq: s, ...msg }) })
await call({ kind: "ping" })

async function time(name, fn) {
  const s = performance.now(); const r = await fn(); return { name, ms: Math.round((performance.now() - s) * 10) / 10, r }
}
const results = []
const allItems = itemsOf(files)
for (const size of [8, 16, 32, 64]) {
  const batches = []
  for (let i = 0; i < allItems.length; i += size) batches.push(allItems.slice(i, i + size))
  results.push(await time(`A-main-open-read-close-b${size}`, async () => {
    for (const b of batches) await Promise.all(b.map(async item => {
      const p = item.path
      const fd = await open(p, "r"); try {
        const before = await fd.stat({ bigint: true })
        const buf = Buffer.allocUnsafe(Number(before.size) + 1); let total = 0
        for (;;) { const r = await fd.read(buf, total, buf.length - total, total); if (r.bytesRead <= 0) break; total += r.bytesRead; if (total >= buf.length) break }
      } finally { await fd.close() }
    })); return files.length
  }))
  results.push(await time(`B-main-full-b${size}`, async () => {
    for (const b of batches) await Promise.all(b.map(async item => {
      const p = item.path
      const fd = await open(p, "r"); try {
        const before = await fd.stat({ bigint: true }); const i1 = await realpath(p)
        if (!before.isFile() || i1 !== p) throw new Error("before")
        const buf = Buffer.allocUnsafe(Number(before.size) + 1); let total = 0
        for (;;) { const r = await fd.read(buf, total, buf.length - total, total); if (r.bytesRead <= 0) break; total += r.bytesRead; if (total >= buf.length) break }
        const after = await fd.stat({ bigint: true }); const i2 = await realpath(p)
        if (total !== Number(before.size) || before.ino !== after.ino || before.dev !== after.dev || after.size !== before.size || i2 !== p) throw new Error("after")
      } finally { await fd.close() }
    })); return files.length
  }))
  results.push(await time(`C-main-open-read-close-worker-meta-b${size}`, async () => {
    for (const b of batches) {
      const handles = await Promise.all(b.map(async item => {
        const p = item.path
        const fd = await open(p, "r")
        return { path: p, fd, ino: item.ino, dev: item.dev, handle: fd }
      }))
      try {
        const beforeRes = await call({ kind: "beforeMany", items: handles.map(h => ({ path: h.path, fd: h.fd.fd, ino: h.ino, dev: h.dev })), max: MAX })
        if (beforeRes.out.some(x => x.error)) throw new Error(beforeRes.out.find(x => x.error).error)
        await Promise.all(handles.map(async (h, i) => {
          const before = beforeRes.out[i]
          h.before = before
          if (before.oversized) return
          const buf = Buffer.allocUnsafe(before.beforeSize + 1); let total = 0
          for (;;) { const r = await h.fd.read(buf, total, buf.length - total, total); if (r.bytesRead <= 0) break; total += r.bytesRead; if (total >= buf.length) break }
          h.total = total
        }))
        const afterRes = await call({ kind: "afterMany", items: handles.map(h => ({ path: h.path, fd: h.fd.fd, ino: h.ino, dev: h.dev, before: h.before, total: h.total ?? 0 })), max: MAX })
        if (afterRes.out.some(x => x.error)) throw new Error(afterRes.out.find(x => x.error).error)
      } finally { await Promise.all(handles.map(h => h.fd.close())) }
    }
    return files.length
  }))
  results.push(await time(`D-worker-hybrid-b${size}`, async () => {
    for (const b of batches) { const r = await call({ kind: "readHybrid", items: b, max: MAX }); if (r.out.some(x => x.error)) throw new Error(r.out.find(x => x.error).error) }
    return files.length
  }))
}
function itemsOf(list) { return list.map((p) => byPath.get(p)) }
console.log(JSON.stringify({ count: COUNT, node: process.version, results }, null, 2))
writeFileSync(path.join(here, `probe-components-${COUNT}.json`), JSON.stringify({ count: COUNT, node: process.version, results }, null, 2) + "\n")
await worker.terminate()
rmSync(base, { recursive: true, force: true, maxRetries: 5 })
