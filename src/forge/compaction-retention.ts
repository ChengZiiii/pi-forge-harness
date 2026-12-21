import { buildSessionProjection, findCutPoint, type SessionBeforeCompactEvent, type SessionEntry } from '@earendil-works/pi-coding-agent'

// Pi has already prepared the original cut when the extension runs. Recompute only
// explicit overrides using the public cut API and the edited, projected transcript.
export function applyRetention(event: SessionBeforeCompactEvent, keepRecentTokens: number) {
  const p = event.preparation
  if (event.reason === 'overflow' || keepRecentTokens === p.settings.keepRecentTokens) return event
  const projection = buildSessionProjection(event.branchEntries)
  const entries: SessionEntry[] = []
  const messages: typeof p.messagesToSummarize = []
  for (const { sourceEntry, messages: visible } of projection.entries) {
    if (sourceEntry.type === 'compaction') continue
    for (const message of visible) {
      if (message.role === 'system') continue
      // A projected replacement must not be measured or summarized using its original text.
      entries.push(sourceEntry.type === 'message' ? { ...sourceEntry, message } as SessionEntry : sourceEntry)
      messages.push(message)
    }
  }
  const cut = findCutPoint(entries, 0, entries.length, keepRecentTokens)
  const index = cut.firstKeptEntryIndex
  if (!index || !entries[index]) return undefined
  const start = cut.isSplitTurn && cut.turnStartIndex >= 0 ? cut.turnStartIndex : index
  const fileOps = { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() }
  const previous = projection.entries[0]?.sourceEntry
  if (previous?.type === 'compaction') {
    const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined
    for (const [values, target] of [[details?.readFiles, fileOps.read], [details?.modifiedFiles, fileOps.edited]] as const) {
      if (Array.isArray(values)) for (const file of values) if (typeof file === 'string') target.add(file)
    }
  }
  for (const msg of messages.slice(0, index)) {
    const calls = msg.role === 'assistant' ? msg.content.filter(c => c.type === 'toolCall') : msg.role === 'toolResult' ? msg.nestedCalls?.calls ?? [] : []
    for (const call of calls) {
      const path = (call.arguments as { path?: unknown })?.path
      if (typeof path !== 'string') continue
      if (call.name === 'read') fileOps.read.add(path)
      if (call.name === 'edit') fileOps.edited.add(path)
      if (call.name === 'write') fileOps.written.add(path)
    }
  }
  return { ...event, preparation: { ...p, fileOps, settings: { ...p.settings, keepRecentTokens },
    firstKeptEntryId: entries[index].id, isSplitTurn: cut.isSplitTurn,
    messagesToSummarize: messages.slice(0, start), turnPrefixMessages: messages.slice(start, index) } }
}
