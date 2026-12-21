import { resolve } from 'node:path'
import { lstatSync, readdirSync } from 'node:fs'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import { convertToLlm, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SettingsManager } from '@earendil-works/pi-coding-agent'
import type { HarnessAttempt } from './harness-runtime.js'
import { readCompactionSettings, resolveCompactionPolicy, shouldTriggerCompaction } from './compaction-settings.js'
import { applyRetention } from './compaction-retention.js'
import { modelKey, requestSummary, type SentTranscript } from './compaction-request.js'

export function configureWorkerCompaction(manager: SettingsManager, model: NonNullable<ExtensionContext['model']>, agentDir: string) {
  const settings = readCompactionSettings(agentDir)
  if (!Object.keys(settings).length) return
  const host = manager.getCompactionSettings(model)
  const policy = resolveCompactionPolicy({ host, settings, windowTokens: model.contextWindow })
  if (policy.status === 'fallback') return
  const { reserveTokens, keepRecentTokens } = policy
  manager.applyOverrides({ compaction: { modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens, keepRecentTokens } } } })
}

// Pi 1.10 does not expose the host handler registry to extensions. Cooperating
// providers can claim this event without sharing a transcript or credentials.
function hasSummaryOwner(pi: ExtensionAPI, ctx: ExtensionContext) {
  const claim = { claimed: false }
  pi.events.emit('pi-forge:summary-owner', claim)
  if (claim.claimed) return true
  const settings = pi.getSettings()
  const candidates = [...(settings.extensions ?? []), ...(settings.packages ?? []).map(p => typeof p === 'string' ? p : p.source)]
  const dirs = [resolve(getAgentDir(), 'extensions')]
  if (ctx.isProjectTrusted()) dirs.push(resolve(ctx.cwd, '.pi/extensions'))
  for (const dir of dirs) {
    try {
      const info = lstatSync(dir)
      if (!info.isDirectory() || info.isSymbolicLink()) return true
      if (readdirSync(dir, { withFileTypes: true }).some(e => e.isDirectory() || /[.][cm]?[jt]s$/i.test(e.name))) return true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true }
  }
  if (!candidates.length) return false
  const owner = pi.getAllTools().find(tool => tool.name === 'session_search')?.sourceInfo
  // Unknown configured extensions cannot be assumed to be observers only.
  return candidates.some(source => {
    if (source === owner?.source || /^npm:pi-forge-harness(?:@[^/]+)?$/.test(source)) return false
    const root = resolve(getAgentDir(), source)
    return !owner || (resolve(owner.path) !== root && resolve(owner.path) !== resolve(root, 'dist/index.js'))
  })
}

export function createCompactionController(main: boolean) {
  let sent: SentTranscript | undefined
  let active: HarnessAttempt | undefined
  let lastRequested: string | undefined
  let api: ExtensionAPI
  function attach(pi: ExtensionAPI) {
    api = pi
    pi.on('context_with_system', (event, ctx) => {
      sent = undefined
      if (!ctx.model) return
      const settings = readCompactionSettings()
      if (!Object.keys(settings).length || settings.summaryModel || settings.reuseCache === false) return
      sent = { messages: structuredClone(convertToLlm(event.messages)), tools: pi.getActiveTools(),
        modelKey: modelKey(ctx.model), sessionId: ctx.sessionManager.getSessionId() }
    })
    if (!main) return
    pi.on('agent_settled', async (event, ctx) => {
      if (event.aborted || active || !ctx.model || ctx.hasPendingMessages()) return
      const settings = readCompactionSettings()
      if (!Object.keys(settings).length || hasSummaryOwner(pi, ctx)) return
      const usage = ctx.getContextUsage()
      if (usage?.tokens == null) return
      const defaults = pi.getSettings().compaction
      const host = { ...defaults, ...defaults?.modelOverrides?.[`${ctx.model.provider}/${ctx.model.id}`] }
      const policy = resolveCompactionPolicy({ settings, host, windowTokens: usage.contextWindow })
      const key = `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getLeafId()}`
      if (policy.status !== 'ready' || policy.source !== 'forge' || key === lastRequested || !shouldTriggerCompaction(usage.tokens, policy)) return
      lastRequested = key
      // Pi's public compact() aborts any current turn. Only call after final settlement.
      await new Promise<void>(resolve => ctx.compact({ onComplete: () => resolve(), onError: () => {
        resolve()
        if (ctx.hasUI) ctx.ui.notify('No progress on context compaction', 'warning')
      } }))
    })
  }
  async function summarize(event: SessionBeforeCompactEvent, ctx: ExtensionContext, attempt: HarnessAttempt) {
    const settings = readCompactionSettings()
    if (!Object.keys(settings).length) return
    if (main && hasSummaryOwner(api, ctx)) {
      if (ctx.hasUI) ctx.ui.notify('Another summary provider may be active. Forge left compaction to Pi.', 'warning')
      return
    }
    if (active || !attempt.isCurrent()) return { cancel: true }
    const usage = ctx.getContextUsage()
    const policy = resolveCompactionPolicy({ settings, host: event.preparation.settings, windowTokens: usage?.contextWindow ?? ctx.model?.contextWindow })
    if (main && event.reason === 'threshold' && policy.status === 'ready' && policy.source === 'forge' &&
        !shouldTriggerCompaction(usage?.tokens ?? event.preparation.tokensBefore, policy)) return { cancel: true }
    if (main && settings.keepRecentTokens !== undefined && policy.status !== 'fallback') {
      const adjusted = applyRetention(event, policy.keepRecentTokens)
      if (!adjusted) {
        if (ctx.hasUI) ctx.ui.notify('Nothing to compact with the selected retention target.', 'warning')
        return { cancel: true }
      }
      event = adjusted
    }
    active = attempt
    const signal = AbortSignal.any([event.signal, attempt.signal, AbortSignal.timeout(Math.max(0, Math.floor(Math.min(120000, attempt.remainingMs() ?? 120000))))])
    const warn = (message: string) => { if (ctx.hasUI && attempt.isCurrent()) ctx.ui.notify(message, 'warning') }
    let abort: () => void = () => {}
    try {
      signal.throwIfAborted()
      const branch = ctx.sessionManager.getBranch()
      const sessionId = ctx.sessionManager.getSessionId()
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })
      const result = await Promise.race([cancelled, requestSummary(event, ctx, settings, signal, sent, api.getActiveTools(), warn)])
      // Worker receipts append metadata while Pi is compacting. They do not invalidate the cut.
      const now = ctx.sessionManager.getBranch()
      if (signal.aborted || !attempt.isCurrent() || sessionId !== ctx.sessionManager.getSessionId() ||
          branch.some((entry, i) => now[i]?.id !== entry.id) ||
          now.slice(branch.length).some(e => e.type === 'context_edit' || e.type === 'compaction')) return { cancel: true }
      return result
    } catch {
      if (!event.signal.aborted) warn('Context summary failed or expired; history unchanged. No automatic retry.')
      return { cancel: true }
    } finally {
      signal.removeEventListener('abort', abort)
      active = undefined
      sent = undefined
    }
  }
  return { attach, summarize }
}
