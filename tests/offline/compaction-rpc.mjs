import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs'
import { checkVersions } from './version-check.mjs'
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs'

const extension = path.resolve(process.env.PI_FORGE_DIST ?? 'dist/index.js')
const facts = Object.fromEntries('goal constraints decisions completed inProgress blockers evidence files next unanswered'.split(' ').map(k => [k, 'SUMMARY_503']))
const matrix = [false, true].flatMap(enhanced => ['manual', 'automatic', 'cancel', 'failure'].map(mode => ({ enhanced, mode, forge: enhanced })))
for (const mode of ['default', 'disabled', 'reserve', 'cleared']) matrix.push({ enhanced: false, mode, forge: true })
for (const { enhanced, mode, forge } of matrix) {
  const root = mkdtempSync(path.join(tmpdir(), 'forge-rpc-comparison-'))
  const cwd = path.join(root, 'work'), log = path.join(root, 'calls.jsonl'), script = path.join(root, 'script.json')
  mkdirSync(cwd)
  const { agent, env, networkLog } = createIsolatedEnv(root, { extra: { OFFLINE_COMPACT_MATRIX: '1', OFFLINE_COMPACT_CAPTURE: '1', OFFLINE_SCRIPT_FILE: script, OFFLINE_PROVIDER_LOG: log } })
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ compaction: { enabled: mode !== 'disabled', keepRecentTokens: 1 } }))
  const config = path.join(agent, 'forgeharness.json')
  const snapshot = () => existsSync(config) ? readFileSync(config, 'utf8') : null
  if (enhanced) writeFileSync(config, JSON.stringify({ compaction: { reuseCache: false } }))
  if (['reserve', 'cleared'].includes(mode)) writeFileSync(config, JSON.stringify({ compaction: { strategy: 'reserve' } }))
  let before = snapshot()
  const summaryCalls = enhanced || ['cancel', 'failure'].includes(mode) ? 1 : 2
  const summary = { text: enhanced ? JSON.stringify(facts) : 'SUMMARY_503', delay: mode === 'cancel' ? 900 : 0, fail: mode === 'failure' }
  writeFileSync(script, JSON.stringify([{ text: 'first' }, { text: 'second', input: mode === 'automatic' ? 990000 : ['default', 'disabled', 'reserve', 'cleared'].includes(mode) ? 900000 : 100 }, ...Array(summaryCalls).fill(summary), { text: 'RECOVERED' }]))
  const args = ['--mode', 'rpc', '--offline', '--approve', '--no-mcp', '--no-skills', '--no-context-files', '--no-themes', '--no-prompt-templates', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(offlineDir, 'todo-provider.js')]
  if (forge) args.push('--extension', extension)
  if (!enhanced && mode === 'manual') console.log(checkVersions(defaultPi, env, path.join(root, 'coverage')), extension)
  const proc = spawnPiRpc({ args, cwd, env, label: mode })
  let seq = 0
  async function rpc(type, data = {}) {
    const i = proc.records.length, id = String(++seq)
    proc.send({ id, type, ...data })
    const r = await proc.waitRecordFrom(i, e => e.type === 'response' && e.id === id, type)
    if (type !== 'compact') assert(r.success, JSON.stringify(r))
    if (type === 'prompt') await proc.waitRecordFrom(i, e => e.type === 'agent_settled', 'settled')
    return r
  }
  try {
    const { commands } = (await rpc('get_commands')).data
    const agents = commands.find(c => c.name === 'agents')
    if (forge) assert.equal(path.resolve(agents.sourceInfo.path).toLowerCase(), extension.toLowerCase())
    else assert.equal(agents, undefined)
    await rpc('prompt', { message: 'ORIGINAL_325' })
    assert.equal(snapshot(), before)
    if (mode === 'cleared') {
      writeFileSync(config, '{}')
      before = snapshot()
    }
    await rpc('prompt', { message: 'recent' })
    const success = !['cancel', 'failure'].includes(mode)
    if (!['automatic', 'default', 'cleared'].includes(mode)) {
      assert.equal(readJsonl(log).length, 2)
      assert.equal(proc.records.filter(e => e.type === 'compaction_start').length, 0)
      const pending = rpc('compact', { customInstructions: 'retain numbers' })
      if (mode === 'cancel') {
        const deadline = Date.now() + 5000
        while (readJsonl(log).length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
        assert(readJsonl(log).length >= 3)
        await rpc('abort')
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      assert.equal((await pending).success, success)
    }
    const file = (await rpc('get_state')).data.sessionFile
    assert(path.resolve(file).startsWith(root + path.sep))
    const entries = readJsonl(file).filter(e => e.type === 'compaction')
    assert.equal(entries.length, Number(success))
    if (success) assert.equal(!!entries[0].details?.anchors, enhanced)
    assert.equal(readJsonl(log).length, 2 + summaryCalls)
    await rpc('prompt', { message: 'continue' })
    const calls = readJsonl(log)
    assert.equal(calls.length, 3 + summaryCalls)
    assert.equal(calls.at(-1).summary, success)
    assert.equal(calls.at(-1).original, !success)
    assert(readJsonl(file).some(e => e.message?.role === 'assistant' && e.message.content.some(c => c.text === 'RECOVERED')))
    assert.equal(snapshot(), before)
    assert.equal(readJsonl(file).filter(e => e.type === 'compaction').length, Number(success))
    assert.deepEqual(proc.extensionErrors(), [])
    console.log(JSON.stringify({ enhanced, mode, calls: calls.length, commits: entries.length }))
  } finally { assert.equal(await proc.stop(), 0) }
  assert.deepEqual(readJsonl(networkLog), [])
}
