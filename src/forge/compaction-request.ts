import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context, Message } from '@earendil-works/pi-ai'
import { convertToLlm, estimateTokens, type ExtensionContext, type SessionBeforeCompactEvent } from '@earendil-works/pi-coding-agent'
import { hostSupportedThinkingLevels } from './pool/model-capability.js'
import { resolveSummaryModelTarget, type ForgeCompactionSettings } from './compaction-policy.js'
import { buildSummary, summaryHistory, summaryInstructions } from './compaction-summary.js'

export interface SentTranscript {
  messages: Message[]
  sessionId: string
  modelKey: string
  tools: string[]
}

export function modelKey(model: NonNullable<ExtensionContext['model']>) {
  return JSON.stringify([model.provider, model.id, model.api, model.baseUrl])
}

function prefixFor(event: SessionBeforeCompactEvent, ctx: ExtensionContext, sent: SentTranscript | undefined, tools: string[]) {
  if (!sent || !ctx.model || sent.sessionId !== ctx.sessionManager.getSessionId() || sent.modelKey !== modelKey(ctx.model) ||
      !isDeepStrictEqual(sent.tools, tools) || sent.messages[0]?.role !== 'system') return
  const projected = ctx.sessionManager.buildSessionProjection().entries
  const cut = projected.findIndex(e => e.sourceEntry.id === event.preparation.firstKeptEntryId)
  if (cut < 0) return
  const history = convertToLlm(projected.slice(0, cut).flatMap(e => e.messages)).filter(m => m.role !== 'system')
  // Reuse only complete, unchanged messages up to Pi's cut. Never include the retained tail.
  let n = 0, end = 0
  for (const [i, message] of sent.messages.entries()) {
    if (message.role === 'system') continue
    if (!isDeepStrictEqual(message, history[n])) return
    end = i + 1
    if (++n === history.length) break
  }
  if (!n || n !== history.length) return
  const messages = sent.messages.slice(0, end)
  if (messages.some(m => m.role === 'assistant' && m.content.some(c => c.type === 'thinking'))) return
  return messages
}

export async function requestSummary(event: SessionBeforeCompactEvent, ctx: ExtensionContext,
  settings: ForgeCompactionSettings, signal: AbortSignal, sent: SentTranscript | undefined, tools: string[],
  warn: (reason: string) => void) {
  const current = ctx.model
  if (!current) return
  const registry = ctx.modelRegistry
  const target = resolveSummaryModelTarget({ settings, sessionModel: current })
  const fallback = (reason: string) => { warn(`Using Pi summary: ${reason}`); return undefined }
  if (target.status === 'invalid') return fallback('invalid target')
  if (target.status === 'independent' && target.blocked) return fallback('target not approved')
  const model = target.status === 'follow' ? current : registry.getAvailable().find(m => m.provider === target.provider && m.id === target.modelId)
  if (!model) return fallback('model unavailable')
  const auth = await registry.getApiKeyAndHeaders(model)
  signal.throwIfAborted()
  if (!auth.ok) return fallback('authentication unavailable')
  const key = JSON.stringify([model.provider, model.id, model.api, auth.baseUrl ?? model.baseUrl])
  if (target.status === 'independent') {
    if (createHash('sha256').update(key).digest('hex') !== settings.summaryEndpointHash) return fallback('destination changed')
    if (target.thinking && !hostSupportedThinkingLevels(model).includes(target.thinking)) return fallback('thinking level unavailable')
    if ([...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages].some(m =>
      'content' in m && Array.isArray(m.content) && m.content.some(c => c.type === 'image'))) return fallback('media in history')
  }
  const maxTokens = Math.min(4096, model.maxTokens)
  const fits = (messages: Message[]) => Number.isSafeInteger(model.contextWindow) && maxTokens >= 256 &&
    messages.reduce((total, message) => total + estimateTokens(message), 0) + maxTokens + 512 <= model.contextWindow
  const instruction = summaryInstructions(event)
  const user = (content: string): Message => ({ role: 'user', content, timestamp: Date.now() })
  let context: Context | undefined
  let reason: string | undefined = target.cacheReuseReason
  if (target.reuseCache) {
    const prefix = key === modelKey(current) && prefixFor(event, ctx, sent, tools)
    if (prefix) {
      const messages = [...prefix, user(instruction)]
      if (fits(messages)) context = { messages }
      else reason = 'prefix exceeds safe input budget'
    } else reason = 'no verified request prefix'
  }
  const reuse = !!context
  if (!context) {
    context = { messages: [user(`${summaryHistory(event)}\n\n${instruction}`)] }
    if (!fits(context.messages)) return fallback('insufficient input or output budget')
  }
  signal.throwIfAborted()
  const started = performance.now()
  const response = await registry.streamSimple(model, context, {
    signal, maxTokens, maxRetries: 0, toolChoice: 'none', cacheRetention: reuse ? 'short' : 'none',
    ...(reuse ? { sessionId: ctx.sessionManager.getSessionId() } : {}),
    ...(target.thinking && target.thinking !== 'off' ? { reasoning: target.thinking } : {}),
  }).result()
  signal.throwIfAborted()
  const result = buildSummary(event, response)
  const usage = response.usage
  return { compaction: { ...result, details: { ...result.details,
    provider: response.provider, model: response.model, elapsedMs: Math.round(performance.now() - started),
    prefixMessages: reuse ? context.messages.length - 1 : 0, cacheFallback: reason,
    cacheRead: usage?.cacheRead ?? null, cacheWrite: usage?.cacheWrite ?? null, cost: usage?.cost?.total ?? null,
  } } }
}
