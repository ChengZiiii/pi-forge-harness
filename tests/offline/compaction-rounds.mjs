import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const root = mkdtempSync(path.join(tmpdir(), 'forge-compact-rounds-'))
const agentDir = path.join(root, 'agent'), cwd = path.join(root, 'work')
for (const d of [agentDir, cwd]) mkdirSync(d)
Object.assign(process.env, { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_OFFLINE: '1',
  PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_FORGE_ENABLED: '1', PI_FORGE_SCHEDULE_ENABLED: '0',
  XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root })
const sdk = await import('@earendil-works/pi-coding-agent')
const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai')
const main = (await import(pathToFileURL(path.resolve(process.env.PI_FORGE_DIST ?? 'dist/index.js')).href)).default
const modelRuntime = await sdk.ModelRuntime.create({ authPath: path.join(agentDir, 'auth.json'), modelsPath: null,
  modelsStorePath: path.join(agentDir, 'store.json'), refreshOnCreate: false, allowModelNetwork: false })
const requests = []
let failure = '', usage = 100, delaySummary = false, overflow = false
const facts = { goal: 'deliver 39', constraints: 'limit 32', decisions: 'green replaces red', completed: 'probe', inProgress: 'test', blockers: 'E_FAIL', evidence: 'E_FAIL 503', files: 'a.ts', next: 'verify 39', unanswered: 'deadline?' }
for (const provider of ['fixture', 'secondary']) modelRuntime.registerProvider(provider, {
  baseUrl: 'http://127.0.0.1:1', apiKey: 'synthetic', api: `${provider}-script`,
  models: [{ id: 'local', name: 'Fixture', reasoning: provider === 'secondary', input: ['text'], contextWindow: 262144, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  streamSimple(model, context, options) {
    const messages = context.messages
    const structured = JSON.stringify(messages.at(-1)).includes('Return ONLY a JSON object')
    const summary = structured || JSON.stringify(messages[0]).includes('summarization assistant')
    requests.push({ provider, summary, structured, messages: structuredClone(messages), reasoning: options.reasoning, choice: options.toolChoice, cache: options.cacheRetention })
    const stream = createAssistantMessageEventStream()
    const text = summary ? failure || (structured ? JSON.stringify(facts) : Object.values(facts).join('; ')) : 'ok'
    const message = { role: 'assistant', content: [{ type: 'text', text }], api: model.api, provider, model: model.id,
      usage: { input: usage - 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: usage, cost: { ...model.cost, total: provider === 'secondary' ? 0.00178 : 0.00655 } }, stopReason: 'stop', timestamp: Date.now() }
    if (overflow && !summary) { message.stopReason = 'length'; overflow = false }
    const finish = () => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message) }
    if (delaySummary && summary) setTimeout(finish, delaySummary === 'timeout' ? 120500 : 350)
    else finish()
    return stream
  },
})
const model = modelRuntime.getModel('fixture', 'local'), other = modelRuntime.getModel('secondary', 'local')
const hash = createHash('sha256').update(JSON.stringify([other.provider, other.id, other.api, other.baseUrl])).digest('hex')
const independent = { thinking: 'high', summaryModel: 'secondary/local', summaryEndpointHash: hash, crossProviderConsent: { provider: 'secondary', modelRef: 'secondary/local', endpointHash: hash } }
function save(compaction) { writeFileSync(path.join(agentDir, 'forgeharness.json'), JSON.stringify({ compaction })) }
async function open(sm, enabled, selected = model, automatic = true, extra = []) {
  const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: automatic, reserveTokens: 16384, keepRecentTokens: 1 } })
  const loader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: enabled ? [{ name: 'forge', factory: main }, ...extra] : [] })
  await loader.reload()
  assert.deepEqual(loader.getExtensions().errors, [])
  const { session } = await sdk.createAgentSession({ cwd, agentDir, modelRuntime, model: selected, resourceLoader: loader, settingsManager, sessionManager: sm })
  await session.bindExtensions({ mode: 'print' })
  return session
}
async function close(session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose() }
if (process.argv.includes('--timeout')) {
  save({ reuseCache: false })
  const sm = sdk.SessionManager.inMemory(cwd), session = await open(sm, true)
  try {
    await session.prompt('one'); await session.prompt('two')
    delaySummary = 'timeout'
    const start = performance.now()
    await assert.rejects(session.compact(), /cancel/i)
    const elapsed = performance.now() - start
    assert(elapsed >= 119900)
    await new Promise(resolve => setTimeout(resolve, 1000))
    assert.equal(requests.length, 3)
    assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 0)
    await session.prompt('continue')
    assert.equal(requests.length, 4)
    console.log(JSON.stringify({ elapsed, lateCommit: false }))
  } finally { await close(session) }
} else if (process.argv.includes('--switch')) {
  save({ strategy: 'percent', percent: 88, reuseCache: false })
  const sm = sdk.SessionManager.inMemory(cwd), session = await open(sm, true)
  try {
    usage = 30000
    await session.prompt('large window')
    assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 0)
    await session.setModel({ ...other, contextWindow: 32768 })
    usage = 100 // isolate the pre-turn check from the next response's threshold
    await session.prompt('small window')
    await session.waitForIdle()
    assert.equal(session.getContextUsage().contextWindow, 32768)
    assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 1)
    assert.deepEqual(requests.filter(r => r.structured).map(r => r.provider), ['secondary'])
  } finally { await close(session) }
} else if (process.argv.includes('--conflict')) {
  save({ reuseCache: true })
  let calls = 0
  const owner = { name: 'summary-owner', factory: pi => {
    pi.events.on('pi-forge:summary-owner', claim => { claim.claimed = true })
    pi.on('session_before_compact', event => {
      calls++
      const { firstKeptEntryId, tokensBefore } = event.preparation
      return { compaction: { summary: 'owned summary', firstKeptEntryId, tokensBefore } }
    })
  } }
  const sm = sdk.SessionManager.inMemory(cwd), session = await open(sm, true, model, true, [owner])
  try {
    await session.prompt('first'); await session.prompt('second')
    const n = requests.length
    assert.equal((await session.compact()).summary, 'owned summary')
    assert.equal(requests.length, n); assert.equal(calls, 1)
  } finally { await close(session) }
} else if (process.argv.includes('--races')) {
  for (const mode of ['cancel', 'overflow', 'queue']) {
    save({ strategy: 'percent', percent: 88, reuseCache: false })
    const sm = sdk.SessionManager.inMemory(cwd), session = await open(sm, true)
    const events = []
    session.subscribe(e => { if (e.type === 'compaction_end') events.push({ reason: e.reason, aborted: e.aborted, retry: e.willRetry }) })
    try {
      usage = 100
      await session.prompt('first turn')
      await session.prompt('second turn')
      const start = requests.length
      delaySummary = mode !== 'overflow'
      if (mode === 'cancel') {
        const pending = session.compact()
        await new Promise(r => setTimeout(r, 50))
        assert(requests.at(-1).structured)
        session.abortCompaction()
        await assert.rejects(pending, /cancel/i)
        await new Promise(r => setTimeout(r, 400))
        assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 0)
        await session.prompt('continue after cancel')
        assert.equal(requests.length - start, 2)
      } else if (mode === 'overflow') {
        overflow = true
        await session.prompt('recover overflow')
        assert(events.some(e => e.reason === 'overflow' && !e.aborted && e.retry), JSON.stringify(events))
        assert.equal(requests.length - start, 3)
      } else {
        usage = 250000
        const pending = session.prompt('automatic')
        await new Promise(r => setTimeout(r, 90))
        assert(requests.at(-1).structured)
        usage = 100
        await session.prompt('queued followUp', { streamingBehavior: 'followUp' })
        await pending
        await session.waitForIdle()
        assert(JSON.stringify(requests.at(-1).messages).includes('queued followUp'))
        assert.equal(requests.length - start, 3)
      }
      assert.equal(requests.slice(start).filter(e => e.structured).length, 1)
      assert.equal(events.length, 1)
      assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, Number(mode !== 'cancel'))
      console.log(JSON.stringify({ mode, events, calls: requests.length - start }))
    } finally { await close(session) }
  }
} else if (process.argv.includes('--retention')) {
  for (const keepRecentTokens of [1, 800, 20000]) {
    save({ keepRecentTokens, reuseCache: false })
    const sm = sdk.SessionManager.inMemory(cwd), session = await open(sm, true)
    try {
      for (let i = 0; i < 5; i++) await session.prompt('U' + i + ' ' + 'X'.repeat(2000))
      const start = requests.length
      if (keepRecentTokens === 20000) {
        await assert.rejects(session.compact(), /cancel/i)
        assert.equal(requests.length, start)
      } else {
        const result = await session.compact()
        const entry = sm.getEntry(result.firstKeptEntryId)
        console.log(JSON.stringify({ keepRecentTokens, role: entry.message.role, text: JSON.stringify(entry.message.content).slice(0, 55) }))
        assert.equal(entry.message.role, keepRecentTokens === 1 ? 'assistant' : 'user')
        if (keepRecentTokens === 800) assert.match(JSON.stringify(entry.message.content), /U3/)
      }
    } finally { await close(session) }
  }
} else if (process.argv.includes('--fallback')) {
  for (const [name, settings] of Object.entries({
    unapproved: { ...independent, crossProviderConsent: undefined },
    changed: { ...independent, summaryEndpointHash: '0'.repeat(64), crossProviderConsent: { ...independent.crossProviderConsent, endpointHash: '0'.repeat(64) } },
    unsupported: { ...independent, thinking: 'max' },
    unavailable: { ...independent, summaryModel: 'fixture/missing' },
    small: independent,
    auth: independent,
  })) {
    save(settings)
    const sm = sdk.SessionManager.inMemory(cwd), session = await open(sm, true)
    try {
      if (name === 'auth') {
        const registry = session.extensionRunner.getModelRegistry()
        const resolve = registry.getApiKeyAndHeaders.bind(registry)
        registry.getApiKeyAndHeaders = m => m.provider === 'secondary' ? Promise.resolve({ ok: false, error: 'expired' }) : resolve(m)
      }
      await session.prompt(name === 'small' ? 'X'.repeat(265000) : 'fixture history')
      await session.prompt('keep recent')
      const start = requests.length
      await session.compact()
      const calls = requests.slice(start)
      assert(calls.length && calls.every(r => r.provider === 'fixture' && !r.structured), name)
      assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 1)
      console.log(JSON.stringify({ name, alternateCalls: 0, nativeCalls: calls.length }))
    } finally { await close(session) }
  }
} else if (process.argv.includes('--threshold')) {
  for (const window of [32768, 131072, 262144, 1048576]) for (const automatic of [true, false]) {
    save({ strategy: 'percent', percent: 88, keepRecentTokens: 1, reuseCache: false })
    const sm = sdk.SessionManager.inMemory(cwd)
    const session = await open(sm, true, { ...model, contextWindow: window }, automatic)
    const events = []
    session.subscribe(e => { if (e.type === 'compaction_end') events.push([e.reason, e.aborted]) })
    try {
      const threshold = window - Math.ceil(window * 12 / 100)
      const start = requests.length
      for (const offset of [-1, 0, 1]) {
        usage = threshold + offset
        await session.prompt('critical point ' + offset)
        await new Promise(resolve => setTimeout(resolve, 80))
        const saved = sm.getBranch().filter(e => e.type === 'compaction').length
        console.log(JSON.stringify({ window, automatic, offset, saved, events, actual: session.getContextUsage(), calls: requests.length - start }))
        assert.equal(saved, Number(automatic && offset === 1))
      }
      assert.equal(requests.length - start, automatic ? 4 : 3)
      if (!automatic) await session.compact()
      assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 1)
    } finally { await close(session) }
  }
} else for (const mode of ['native', 'prefix', 'independent']) {
  save(mode === 'independent' ? independent : { reuseCache: true })
  const sm = sdk.SessionManager.create(cwd, path.join(root, mode))
  const session = await open(sm, mode !== 'native')
  try {
    const events = []; session.subscribe(e => { if (e.type.startsWith('compaction_')) events.push(e.type) })
    let first
    for (let i = 0; i < 3; i++) {
      await session.prompt(`Round ${i}: deliver 39; limit 32; red. Probe a.ts. E_FAIL 503. Test. Verify 39. Deadline?`)
      first ??= sm.getBranch().find(e => e.type === 'message' && e.message.role === 'user').id
      await session.prompt(`Round ${i}: green replaces red; keep limit 32`)
      const start = requests.length, before = performance.now()
      const result = await session.compact('Preserve E_FAIL and the decision.')
      const request = requests.at(-1)
      console.log(JSON.stringify({ mode, i, ms: Math.round(performance.now() - before), requests: requests.length - start, provider: request.provider, structured: request.structured, prefix: result.details?.prefixMessages, reason: result.details?.cacheFallback, usage: result.usage?.totalTokens }))
      assert.equal(requests.length, start + (mode === 'native' ? 2 : 1))
      assert.equal(request.provider, mode === 'independent' ? 'secondary' : 'fixture')
      if (mode === 'independent') {
        assert.equal(request.reasoning, 'high')
        assert.equal(result.details.cost, 0.00178)
        assert.equal(result.details.provider, 'secondary')
        assert.equal(result.usage.cost.total, 0.00178)
        assert.equal(session.thinkingLevel, 'off')
      }
      if (mode !== 'native') {
        assert.match(JSON.stringify(request.messages.at(-1)), /Preserve E_FAIL and the decision/)
        const entries = sm.getBranch().filter(e => e.type === 'compaction')
        assert.equal(entries.at(-1).usage.cost.total, result.usage.cost.total)
        assert.equal(entries.reduce((n, e) => n + e.usage.cost.total, 0), (i + 1) * result.usage.cost.total)
        for (const key of ['constraints','decisions','evidence','next','unanswered']) assert(result.summary.includes(facts[key]))
      }
      assert.equal(request.structured, mode !== 'native')
      assert.match(result.summary, /E_FAIL 503/)
      assert.match(result.summary, /green replaces red/)
      assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, i + 1)
      assert.equal(session.model.id, 'local'); assert.equal(session.model.provider, 'fixture')
      if (mode === 'native') continue
      assert(result.details.anchors.includes(first)); assert.equal(request.choice, 'none')
      if (mode === 'prefix') {
        assert(result.details.prefixMessages > 0)
        assert.deepEqual(request.messages.slice(0, -1), requests[start - 1].messages.slice(0, result.details.prefixMessages))
      }
      const tool = session.getToolDefinition('session_search')
      assert(session.getActiveToolNames().includes('session_search'))
      const recalled = await tool.execute('verify', { entryId: first, before: 0, after: 0 }, undefined, undefined, { sessionManager: sm })
      assert.match(recalled.content[0].text, /Round 0: deliver 39; limit 32/)
      assert.equal(requests.length, start + 1)
    }
    assert.deepEqual(events, Array(3).fill(['compaction_start', 'compaction_end']).flat())
    if (mode === 'prefix') {
      await session.prompt('do not commit bad summaries'); failure = 'bad JSON'
      const n = requests.length
      await assert.rejects(session.compact(), /cancel/i)
      assert.equal(requests.length, n + 1); failure = ''
      assert.equal(sm.getBranch().filter(e => e.type === 'compaction').length, 3)
    }
  } finally { await close(session) }
  const reopened = await open(sdk.SessionManager.open(sm.getSessionFile()), false)
  try {
    assert(!reopened.getActiveToolNames().includes('session_search'))
    await reopened.prompt('native continuation')
    assert.match(JSON.stringify(requests.at(-1).messages), /E_FAIL 503/)
  } finally { await close(reopened) }
}
console.log(JSON.stringify({ passed: true, realInference: 0, root }))
