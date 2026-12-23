import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { NativeSearchProcess, nativeFiles } from "../src/forge/tools/search-native.js"
import { SearchResults } from "../src/forge/tools/search-results.js"

class FakeChild extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  stdin = new PassThrough()
  kills: (NodeJS.Signals | undefined)[] = []
  killResult = true
  onKill?: (child: FakeChild, signal: NodeJS.Signals | undefined) => void
  kill(signal?: NodeJS.Signals) {
    this.kills.push(signal)
    this.onKill?.(this, signal)
    return this.killResult
  }
  close(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit("close", code, signal)
    this.stdout.end()
    this.stderr.end()
  }
}

function factory(configure: (child: FakeChild) => void) {
  const children: FakeChild[] = []
  const process = new NativeSearchProcess((() => {
    const child = new FakeChild()
    configure(child)
    children.push(child)
    return child
  }) as any)
  return { process, children }
}

async function runFindToLimit(configure: (child: FakeChild) => void) {
  const root = resolve("native-find-root")
  const file = resolve(root, "match.txt")
  const { process, children } = factory(child => {
    configure(child)
    child.stdout.write(Buffer.concat([Buffer.from("match.txt"), Buffer.alloc(1)]))
  })
  const input = { pattern: "*", limit: 1 }
  const results = new SearchResults("glob", input, root)
  const stat = (path: string) => ({
    ino: path === root ? 1n : 2n,
    dev: 1n,
    isDirectory: () => path === root,
    isFile: () => path === file,
    isSymbolicLink: () => false,
  })
  await nativeFiles({
    process,
    binary: "rg",
    root,
    logicalRoot: root,
    rootIdentity: { dev: 1n, ino: 1n },
    hidden: false,
    input,
    results,
    check() {},
    signal: new AbortController().signal,
    stat,
    realpath: path => resolve(path),
  })
  return { children, results }
}

describe("native search process controller", () => {
  it("accepts a normal find-limit close when kill loses the exit race", async () => {
    const { children, results } = await runFindToLimit(child => {
      child.killResult = false
      child.onKill = current => setTimeout(() => current.close(0, null), 0)
    })
    expect(children[0]!.kills).toEqual([undefined])
    expect(results.records).toHaveLength(1)
  })

  it("rejects abnormal or unconfirmed find-limit shutdown", async () => {
    await expect(runFindToLimit(child => {
      child.killResult = false
      child.onKill = current => setTimeout(() => current.close(2, null), 0)
    })).rejects.toThrow(/early-stop natural exit was abnormal/)

    await expect(runFindToLimit(child => {
      child.killResult = false
    })).rejects.toThrow(/early-stop shutdown unconfirmed/)
  })

  it("rejects signal-less close after find successfully kills the child", async () => {
    await expect(runFindToLimit(child => {
      child.onKill = current => setTimeout(() => current.close(0, null), 0)
    })).rejects.toThrow(/early-stop shutdown did not use a stop signal/)
  })

  it("tracks and confirms an intentionally stopped child", async () => {
    const { process, children } = factory(() => {})
    const handle = process.launch("rg", [])
    expect(process.runningCount).toBe(1)
    const stopping = process.stopAll()
    await new Promise(resolve => setImmediate(resolve))
    children[0]!.close(null, "SIGTERM")
    expect(await stopping).toEqual({ complete: true, idle: true, active: 0, failures: [] })
    expect(handle.isClosed()).toBe(true)
    expect(process.runningCount).toBe(0)
  })

  it("reports an unconfirmed close, then observes late idle", async () => {
    const { process, children } = factory(() => {})
    process.launch("rg", [])
    const first = await process.stopAll(5)
    expect(first).toMatchObject({ complete: false, idle: false, active: 1, failures: [{ error: "process close unconfirmed" }] })
    children[0]!.close(null, "SIGTERM")
    await expect(process.waitForIdle()).resolves.toEqual({ complete: true, idle: true, active: 0, failures: [] })
  })

  it("seals launches and exposes close-driven idle", async () => {
    const { process, children } = factory(() => {})
    process.launch("rg", [])
    let idle = false
    const waiting = process.whenIdle().then(() => { idle = true })
    const stopping = process.stopAll(5)
    expect(() => process.launch("rg", [])).toThrow(/stopping/)
    await stopping
    expect(idle).toBe(false)
    children[0]!.close(null, "SIGTERM")
    await waiting
    expect(idle).toBe(true)
  })

  it("does not reclassify close-before-kill or natural code 0/1 as intentional", async () => {
    const { process, children } = factory(() => {})
    const handle = process.launch("rg", [])
    children[0]!.close(2)
    handle.kill()
    await expect(process.waitForIdle()).resolves.toMatchObject({
      complete: false, idle: true, failures: [{ code: 2, signal: null, error: "process exited abnormally" }],
    })

    const stopped = factory(child => { child.onKill = current => setImmediate(() => current.close(0, null)) })
    stopped.process.launch("rg", [])
    await expect(stopped.process.stopAll()).resolves.toMatchObject({ complete: false, failures: [{ code: 0, signal: null }] })
  })

  it("accepts code 1 as no-match but reports abnormal exits", async () => {
    const { process, children } = factory(() => {})
    process.launch("rg", [])
    children[0]!.close(1)
    await expect(process.waitForIdle()).resolves.toEqual({ complete: true, idle: true, active: 0, failures: [] })

    const failed = factory(() => {})
    failed.process.launch("rg", [])
    failed.children[0]!.close(2)
    await expect(failed.process.waitForIdle()).resolves.toMatchObject({
      complete: false, idle: true, active: 0, failures: [{ code: 2, signal: null }],
    })
  })
})
