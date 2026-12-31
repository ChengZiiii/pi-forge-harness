import { expect, it } from 'vitest'
import { SessionManager, type ExtensionAPI, type SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { buildSummary, summaryHistory, summaryInstructions } from '../src/forge/compaction-summary.js'
import { requestSummary } from '../src/forge/compaction-request.js'
import { HarnessRuntime } from '../src/forge/harness-runtime.js'

function fixture() {
  const sm = SessionManager.inMemory()
  const user = (content: string) => ({ role: 'user' as const, timestamp: 1, content })
  const first = sm.appendMessage(user('limit 32'))
  const removed = sm.appendMessage(user('removed'))
  sm.appendContextEdit(removed, null)
  const kept = sm.appendMessage(user('keep'))
  const event: SessionBeforeCompactEvent = {
    type: 'session_before_compact', reason: 'manual', customInstructions: 'retain 32', willRetry: false,
    signal: new AbortController().signal, branchEntries: sm.getBranch(), preparation: {
      firstKeptEntryId: kept, tokensBefore: 3000, messagesToSummarize: [user('limit 32')],
      previousSummary: 'previous', isSplitTurn: true, turnPrefixMessages: [user('split')],
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      fileOps: { read: new Set(['a', 'b']), edited: new Set(['b']), written: new Set(['c']) },
    },
  }
  const body = { goal: 'deliver', constraints: '32', decisions: '[entry:unknown] ok', completed: 'done', inProgress: 'working', blockers: 'none', evidence: 'E_FAIL', files: 'b', next: 'verify', unanswered: 'none' }
  const response = { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(body) }] } as AssistantMessage
  return { sm, first, event, response }
}

it('uses Pi retention, file lists and only real unedited historical references', () => {
  const { sm, first, event, response } = fixture()
  expect(summaryInstructions(event)).toContain('retain 32')
  expect(summaryHistory(event)).toMatch(/previous.*limit 32.*split/)
  const result = buildSummary(event, response)
  expect(result.details).toEqual({ readFiles: ['a'], modifiedFiles: ['b', 'c'], split: true, anchors: [first] })
  expect(result.summary).not.toContain('unknown')
  sm.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details, true)
  expect(JSON.stringify(sm.buildSessionProjection().entries.map(e => e.messages))).toContain('E_FAIL')
  expect(sm.getSessionFile()).toBeUndefined()
})

it('rejects incomplete, cancelled, malformed and tool-producing summaries', () => {
  const { event, response } = fixture()
  for (const stopReason of ['length', 'aborted', 'error', 'toolUse'] as const) {
    expect(() => buildSummary(event, { ...response, stopReason })).toThrow()
  }
  for (const text of ['', '{}', 'not JSON']) {
    expect(() => buildSummary(event, { ...response, content: [{ type: 'text', text }] })).toThrow()
  }
})

it('prevents stale or rejected asynchronous handlers from falling through to a second request', async () => {
  const { event } = fixture()
  const runtime = new HarnessRuntime({ surface: 'worker' })
  let hook!: (event: SessionBeforeCompactEvent) => Promise<unknown>
  const pi = { on: (_: string, fn: typeof hook) => { hook = fn } } as unknown as ExtensionAPI
  runtime.beginAttempt({ key: 'a' })
  let fail = false
  runtime.registerHooks(pi, 'a', { summarize: async () => {
    if (fail) throw new Error('provider failed')
    runtime.beginAttempt({ key: 'a' })
    return undefined
  } })
  expect(await hook(event)).toEqual({ cancel: true })
  fail = true
  expect(await hook(event)).toEqual({ cancel: true })
  runtime.dispose('test')
})


it('estimates real summary input with the host token estimator and reserves output', async () => {
  const { event, response } = fixture()
  event.preparation.messagesToSummarize = [{ role: 'user', content: '测'.repeat(12000), timestamp: 1 }]
  const model = { provider: 'p', id: 'm', api: 'openai-completions', baseUrl: 'https://test.invalid', contextWindow: 9000, maxTokens: 4096 }
  let calls = 0
  const ctx: any = { model, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }), streamSimple: () => { calls++; return { result: async () => ({ ...response, provider: 'p', model: 'm' }) } } }, sessionManager: { getSessionId: () => 's' } }
  expect(await requestSummary(event, ctx, {}, new AbortController().signal, undefined, [], () => {})).toBeDefined()
  expect(calls).toBe(1)
  model.contextWindow = 5000
  expect(await requestSummary(event, ctx, {}, new AbortController().signal, undefined, [], () => {})).toBeUndefined()
  expect(calls).toBe(1)
})
