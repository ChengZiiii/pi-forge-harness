import { convertToLlm, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SettingsManager } from '@earendil-works/pi-coding-agent'
import type { HarnessAttempt } from './harness-runtime.js'
import { hasSummaryOwner, readRuntimeCompaction, resolveCompactionPolicy, shouldTriggerCompaction } from './compaction-settings.js'
import { applyRetention } from './compaction-retention.js'
import { modelKey, requestSummary, type SentTranscript } from './compaction-request.js'

export function configureWorkerCompaction(manager: SettingsManager, model: NonNullable<ExtensionContext['model']>, agentDir: string) {
  const settings = readRuntimeCompaction(agentDir)
  const host = manager.getCompactionSettings(model)
  const policy = resolveCompactionPolicy({ host, settings, windowTokens: model.contextWindow })
  if (policy.status === 'fallback') return
  const { reserveTokens, keepRecentTokens } = policy
  manager.applyOverrides({ compaction: { modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens, keepRecentTokens } } } })
}

// A custom entry persists extension state but adds nothing to Pi's LLM
// context. Follow the branch (not file order); custom_message is content.
function contextLeaf(manager: ExtensionContext['sessionManager']) {
  let id = manager.getLeafId()
  while (id !== null) {
    const entry = manager.getEntry(id)
    if (entry?.type !== 'custom') break
    id = entry.parentId
  }
  return id
}

export function createCompactionController(main: boolean) {
  let sent: SentTranscript | undefined
  let active: HarnessAttempt | undefined
  // One automatic opportunity per current session leaf, including attempts
  // that Pi starts itself and delegates to its native summary generator.
  const lastRequested = new Map<string, string | null>()
  let api: ExtensionAPI
  function attach(pi: ExtensionAPI) {
    api = pi
    pi.on('context_with_system', (event, ctx) => {
      sent = undefined
      if (!ctx.model) return
      const settings = readRuntimeCompaction()
      if (settings.summaryModel || settings.reuseCache !== true || (main && hasSummaryOwner(pi))) return
      sent = { messages: structuredClone(convertToLlm(event.messages)), tools: pi.getActiveTools(),
        modelKey: modelKey(ctx.model), sessionId: ctx.sessionManager.getSessionId() }
    })
    if (!main) return
    pi.on('agent_settled', async (event, ctx) => {
      if (event.aborted || active || !ctx.model || ctx.hasPendingMessages()) return
      const settings = readRuntimeCompaction()
      if (hasSummaryOwner(pi)) return
      const usage = ctx.getContextUsage()
      if (usage?.tokens == null) return
      const defaults = pi.getSettings().compaction
      const host = { ...defaults, ...defaults?.modelOverrides?.[`${ctx.model.provider}/${ctx.model.id}`] }
      const policy = resolveCompactionPolicy({ settings, host, windowTokens: usage.contextWindow })
      const session = ctx.sessionManager.getSessionId()
      const leaf = contextLeaf(ctx.sessionManager)
      if (policy.status !== 'ready' || policy.source !== 'forge' || lastRequested.get(session) === leaf || !shouldTriggerCompaction(usage.tokens, policy)) return
      lastRequested.set(session, leaf)
      // Pi's public compact() aborts any current turn. Only call after final settlement.
      await new Promise<void>(resolve => ctx.compact({ onComplete: () => resolve(), onError: () => {
        resolve()
        if (ctx.hasUI) ctx.ui.notify('No progress on context compaction', 'warning')
      } }))
    })
  }
  async function summarize(event: SessionBeforeCompactEvent, ctx: ExtensionContext, attempt: HarnessAttempt) {
    const settings = readRuntimeCompaction()
    if (main && hasSummaryOwner(api)) {
      if (ctx.hasUI) ctx.ui.notify('Another extension claimed summaries. Forge left the trigger to Pi and the summary to that extension.', 'warning')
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
      // Native Pi retains the original preparation when no hook result is returned.
      Object.assign(event.preparation, adjusted.preparation)
    }
    // Record after policy cancellations, before either summary path. A
    // failure callback may already see a different leaf. Manual requests
    // (including ctx.compact above) must never consume a new automatic slot.
    if (main && (event.reason === 'threshold' || event.reason === 'overflow')) {
      lastRequested.set(ctx.sessionManager.getSessionId(), contextLeaf(ctx.sessionManager))
    }
    if (!settings.summaryModel && settings.reuseCache === undefined) return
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
