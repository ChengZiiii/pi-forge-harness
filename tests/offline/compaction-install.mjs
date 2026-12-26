import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs'
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs'

const archive = path.resolve(process.argv[2])
const hash = createHash('sha256').update(readFileSync(archive)).digest('hex')
const { name, version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
assert.equal(path.basename(archive), `${name}-${version}-${hash}.tgz`)
const root = mkdtempSync(path.join(tmpdir(), 'forge-compact-install-'))
const work = path.join(root, 'work'), unpack = path.join(root, 'unpack'), source = path.join(unpack, 'package')
for (const d of [work, unpack]) mkdirSync(d)
const script = path.join(root, 'script.json'), log = path.join(root, 'provider.jsonl')
const { agent, env, networkLog } = createIsolatedEnv(root, { extra: { OFFLINE_SCRIPT_FILE: script, OFFLINE_PROVIDER_LOG: log, OFFLINE_COMPACT_CAPTURE: '1' } })
const tar = spawnSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xzf', archive, '-C', unpack], { env, cwd: work })
assert.equal(tar.status, 0)
const packed = JSON.parse(readFileSync(path.join(source, 'package.json'), 'utf8'))
assert.equal(packed.name, name)
assert.equal(packed.version, version)
const config = path.join(agent, 'forgeharness.json')
const initial = JSON.stringify({ compaction: { reuseCache: false }, keep: '保留' })
writeFileSync(config, initial)
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }))
function manage(action) {
  assert.equal(env.PI_CODING_AGENT_DIR, agent)
  const line = [defaultPi, action, source].map(s => `"${s}"`).join(' ')
  const r = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `"${line}"`], { env, cwd: work, windowsVerbatimArguments: true, timeout: 30000 })
  assert.equal(r.status, 0, String(r.stderr))
  const packages = JSON.parse(readFileSync(path.join(agent, 'settings.json'))).packages ?? []
  assert.deepEqual(packages.map(s => path.resolve(agent, s)), action === 'install' ? [source] : [])
}
let file
async function phase(name, turns, run) {
  writeFileSync(script, JSON.stringify(turns))
  const args = ['--mode', 'rpc', '--offline', '--approve', '--no-mcp', '--no-skills', '--no-context-files', '--no-themes', '--no-prompt-templates', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(offlineDir, 'todo-provider.js')]
  if (file) args.push('--session', file)
  const proc = spawnPiRpc({ args, cwd: work, env, label: name })
  async function rpc(type, data = {}) {
    const i = proc.records.length, id = `${name}-${i}`
    proc.send({ id, type, ...data })
    const response = await proc.waitRecordFrom(i, e => e.type === 'response' && e.id === id, type)
    assert(response.success, JSON.stringify(response))
    if (type === 'prompt') await proc.waitRecordFrom(i, e => e.type === 'agent_settled', 'settle')
    return response.data
  }
  try {
    const commands = await rpc('get_commands')
    assert.equal(commands.commands.filter(c => c.name === 'agents').length, Number(name !== 'native'))
    await run(rpc, proc)
    const state = await rpc('get_state')
    assert(state.sessionFile && path.resolve(state.sessionFile).startsWith(root + path.sep))
    file ??= state.sessionFile
    assert.equal(file, state.sessionFile)
    assert.deepEqual(proc.extensionErrors(), [])
  } finally { assert.equal(await proc.stop(), 0) }
  assert.equal(readFileSync(config, 'utf8'), initial)
  console.log(JSON.stringify({ phase: name, hash, calls: readJsonl(log).length }))
}
const facts = Object.fromEntries('goal constraints decisions completed inProgress blockers evidence files next unanswered'.split(' ').map(k => [k, 'SUMMARY_503']))
manage('install')
await phase('installed', [{ text: 'first' }, { text: 'second' }, { text: JSON.stringify(facts) }], async rpc => {
  await rpc('prompt', { message: 'ORIGINAL_325 deadline' })
  await rpc('prompt', { message: 'recent' })
  const result = await rpc('compact', { customInstructions: 'keep numbers' })
  assert(result.details.anchors.length && result.summary.includes('SUMMARY_503'))
})
manage('remove')
await phase('native', [{ text: 'native continued' }], async rpc => {
  await rpc('prompt', { message: 'continue' })
  const last = readJsonl(log).at(-1)
  assert(last.summary && !last.recall && !last.original)
})
manage('install')
await phase('reinstalled', [{ calls: [{ name: 'session_search', args: { query: 'ORIGINAL_325', role: 'user' } }] }, { text: 'recalled' }], async (rpc, proc) => {
  await rpc('prompt', { message: 'look up original deadline' })
  const result = proc.records.find(e => e.type === 'tool_execution_end' && e.toolName === 'session_search')
  assert(result && !result.isError && JSON.stringify(result.result).includes('ORIGINAL_325 deadline'))
})
manage('remove')
assert.deepEqual(readJsonl(networkLog), [])
assert.equal(readJsonl(log).length, 6)
console.log(JSON.stringify({ passed: true, realInference: 0, network: 0 }))
