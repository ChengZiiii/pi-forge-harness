import { channel } from 'node:diagnostics_channel'
import { createRequire } from 'node:module'
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WINDOWS_READ_SOURCE } from '../src/forge/tools/search-win-read.js'

const load = createRequire(import.meta.url)
let available = false
try { available = !!load.resolve('koffi') } catch { /* optional */ }

it.skipIf(process.platform !== 'win32' || !available)('binds Windows reads to the original file, closes every handle and rejects replacements', () => {
  const read = Function('require', 'isCancelled', 'errorInfo', WINDOWS_READ_SOURCE + '\nreturn createWindowsReader(require("koffi"))')(load, () => cancelled, String)
  const dir = mkdtempSync(join(tmpdir(), 'forge-win-read-'))
  const path = join(dir, '目录-😀.txt')
  const bytes = Buffer.from('﻿汉字\r\nlast')
  let cancelled = false, action = ''
  const events: string[] = []
  const audit = channel('pi-forge:win-read')
  const listener = (raw: unknown) => {
    const e = raw as { path: string, type: string }
    if (e.path !== path) return
    events.push(e.type)
    if (e.type === 'open-end' && action === 'cancel') cancelled = true
    if (e.type === 'read-start' && action === 'grow') { action = ''; appendFileSync(path, 'more') }
    if (e.type === 'read-start' && action === 'replace') {
      action = ''
      renameSync(path, path + '.old')
      writeFileSync(path, 'replacement')
    }
  }
  audit.subscribe(listener)
  try {
    writeFileSync(path, bytes)
    const { dev, ino } = statSync(path, { bigint: true })
    const item = { path, dev, ino }
    const result = read(item, bytes.length)
    expect(Buffer.from(result.buffer, 0, result.length)).toEqual(bytes)
    expect(read(item, 2)).toEqual({ oversized: true })
    action = 'grow'
    expect(read(item, 100).ok).toBe(false)
    action = 'replace'
    expect(read(item, 100).ok).toBe(false)
    const start = events.length
    expect(read(item, 100).ok).toBe(false)
    action = 'cancel'
    expect(read(item, 100)).toEqual({ cancelled: true })
    expect(events.slice(start)).not.toContain('read-start')
    expect(events.filter(e => e === 'close')).toHaveLength(6)
  } finally {
    audit.unsubscribe(listener)
    rmSync(dir, { recursive: true, force: true })
  }
})
