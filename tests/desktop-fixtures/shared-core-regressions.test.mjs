import { test } from "node:test"
import assert from "node:assert/strict"
import { SharedDriver } from "../src/shared-driver.ts"
import { REQUIRED_TOOLS } from "../src/session.ts"
import { makeComputerTool } from "../src/tool.ts"

function fixture() {
  const calls = [], children = []
  const gates = new Map()
  const spawnTransport = () => {
    let line, exit
    const child = {
      calls: [], killed: false,
      write(raw) {
        const request = JSON.parse(raw)
        if (!request.id) return
        let result = {}
        if (request.method === "initialize") result = { serverInfo: { name: "fake", version: "0.28.2" } }
        if (request.method === "tools/list") result = { tools: [...new Set([...REQUIRED_TOOLS, "zoom", "set_agent_cursor_enabled"])].map(name => ({ name, inputSchema: { type: "object", properties: ["list_apps", "list_windows", "zoom"].includes(name) ? {} : { session: { type: "string" } }, additionalProperties: false } })) }
        if (request.method === "tools/call") {
          const call = { name: request.params.name, args: request.params.arguments }
          calls.push(call); child.calls.push(call)
          result = { content: [{ type: "text", text: "ok" }], structuredContent: call.name === "get_window_state" ? { snapshot_id: "snapshot", elements: [{ element_index: 1, element_token: "token" }] } : {} }
          if (child.refuse === call.name) { child.refuse = null; result = { isError: true, content: [], structuredContent: { refusal: { code: "session_ended" } } } }
        }
        const respond = () => line(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }))
        const gate = gates.get(request.params?.name ?? request.method)
        if (gate) gate(respond)
        else queueMicrotask(respond)
      },
      onLine(cb) { line = cb }, onExit(cb) { exit = cb }, kill() { child.killed = true }, crash() { exit(1) }, pid() { return children.length },
    }
    children.push(child)
    return child
  }
  const driver = new SharedDriver({ command: "fake", args: [] }, { spawnTransport })
  driver.useLegacyEvents()
  const execute = async (id, args, ask = async () => {}) => {
    const state = driver.owner(id)
    return makeComputerTool({ session: state, driverVersion: () => "0.28.2" }).execute(args, { sessionID: id, messageID: `M${id}`, ask })
  }
  return { driver, calls, children, execute, gates }
}

test("shared owner schema injection overrides caller identity and leaves strict tools untouched", async () => {
  const f = fixture()
  const a = f.driver.owner("A"), b = f.driver.owner("B")
  await a.call("get_window_state", { session: "model-controlled", pid: 1, window_id: 2 })
  await b.call("get_window_state", { pid: 3, window_id: 4 })
  await a.call("list_apps", { session: "model-controlled" })
  assert.equal(f.children.length, 1)
  const windows = f.calls.filter(c => c.name === "get_window_state")
  assert.notEqual(windows[0].args.session, windows[1].args.session)
  assert.notEqual(windows[0].args.session, "model-controlled")
  assert.deepEqual(f.calls.find(c => c.name === "list_apps").args, {})
  assert.throws(() => f.driver.owner(undefined), /missing_session_id/)
  await f.driver.close()
  assert.equal(f.children[0].killed, true)
})

test("idle crash rejects old-token input before respawn and discloses per owner", async () => {
  const f = fixture()
  await f.execute("A", { action: "capture", pid: 1, window_id: 2 })
  const a = f.driver.owner("A"), b = f.driver.owner("B")
  b.sticky = { app: "B", pid: 3, windowId: 4 }
  f.children[0].crash()
  const result = JSON.parse(await f.execute("A", { action: "click", element_index: 1 }))
  assert.equal(result.ok, false)
  assert.equal(result.restarted, true)
  assert.match(result.error, /stale_target/)
  assert.equal(a.sticky, null)
  assert.equal(b.sticky, null)
  assert.equal(b.restarted, true)
  assert.equal(f.calls.some(c => c.name === "click"), false)
  await f.execute("A", { action: "capture", pid: 1, window_id: 2 })
  assert.equal(f.children.length, 2)
  assert.equal(f.children[1].calls[0].name, "start_session")
  await f.driver.close()
})

test("same-owner capture while approval waits refuses implicit retarget", async () => {
  const f = fixture()
  await f.execute("A", { action: "capture", pid: 1, window_id: 2 })
  let approve, entered
  const waiting = new Promise(resolve => { entered = resolve })
  const click = f.execute("A", { action: "click", element_index: 1 }, () => { entered(); return new Promise(resolve => { approve = resolve }) })
  await waiting
  await f.execute("A", { action: "capture", pid: 1, window_id: 9 })
  approve()
  const result = JSON.parse(await click)
  assert.match(result.error, /stale_target/)
  assert.equal(f.calls.some(c => c.name === "click"), false)
  await f.driver.close()
})

test("close during named startup prevents original dispatch and ends the started label", async () => {
  const f = fixture()
  let release, entered
  const waiting = new Promise(resolve => { entered = resolve })
  f.gates.set("start_session", respond => { release = respond; entered() })
  const a = f.driver.owner("A")
  const operation = f.driver.operation(a, "MA", undefined, () => a.call("press_key", { key: "enter" }))
  const rejected = assert.rejects(operation, /closed/)
  await waiting
  const closing = f.driver.close()
  release()
  await rejected
  await closing
  assert.equal(f.calls.some(c => c.name === "press_key"), false)
  assert.equal(f.calls.filter(c => c.name === "end_session").length, 1)
  assert.equal(f.children[0].killed, true)
  assert.throws(() => f.driver.owner("B"), /closing/)
})

test("same-owner zoom while crop click awaits approval rejects changed coordinates", async () => {
  const f = fixture()
  await f.execute("A", { action: "capture", pid: 1, window_id: 2 })
  await f.execute("A", { action: "zoom", x: 10, y: 10, w: 50, h: 50 })
  let approve, entered
  const waiting = new Promise(resolve => { entered = resolve })
  const click = f.execute("A", { action: "click", x: 5, y: 5, from_zoom: true }, () => { entered(); return new Promise(resolve => { approve = resolve }) })
  await waiting
  await f.execute("A", { action: "zoom", x: 200, y: 200, w: 50, h: 50 })
  approve()
  assert.match(JSON.parse(await click).error, /stale_target/)
  assert.equal(f.calls.some(c => c.name === "click"), false)
  assert.equal(f.calls.filter(c => c.name === "zoom").length, 2)
  await f.driver.close()
})

test("owner state, zoom and dedup never cross sessions; status stays lazy", async () => {
  const f = fixture()
  const a = f.driver.owner("A"), b = f.driver.owner("B")
  a.sticky = { app: "A", pid: 1, windowId: 2 }
  a.recordSnapshot(2, "sA", [{ element_index: 1, element_token: "tA" }])
  a.recordZoom(2, { x: 10, y: 20, w: 30, h: 40 })
  assert.equal(b.sticky, null)
  assert.equal(b.tokenFor(2, 1), null)
  assert.equal(b.zoomContextFor(2), null)
  assert.equal(a.shouldAttachScreenshot(2, "image").attach, true)
  assert.equal(a.shouldAttachScreenshot(2, "image").attach, false)
  assert.equal(b.shouldAttachScreenshot(2, "image").attach, true)
  assert.equal((await f.driver.health()).running, false)
  assert.equal(f.children.length, 0)
  assert.match(f.driver.manager.diagnostic("A").reason, /v1/)
  await f.driver.close()
})

test("session-ended revival remains active for named terminal cleanup", async () => {
  const f = fixture()
  const a = f.driver.owner("A")
  await f.driver.operation(a, "MA", undefined, () => a.call("get_window_state", { pid: 1, window_id: 2 }))
  f.children[0].refuse = "get_window_state"
  await f.driver.operation(a, "MA", undefined, () => a.call("get_window_state", { pid: 1, window_id: 2 }))
  assert.equal(a.lifecycleActive, true)
  const owner = f.driver.manager.owner("A")
  f.driver.manager.handleTerminal({ sessionID: "A", executionKey: owner.activeExecution, kind: "succeeded", seq: 1, reliable: true })
  await f.driver.manager.enqueueDirect(async () => {})
  assert.equal(f.calls.filter(c => c.name === "end_session" && c.args.session === owner.label).length, 1)
  await f.driver.close()
})
