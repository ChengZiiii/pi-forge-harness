/**
 * compaction-snapshot.ts — Upstream Pi compaction observation shape.
 *
 * Runtime truth (#325): subagent sessions compact via Pi `AgentSession`
 * auto-compaction. This module maps `compaction_end` events (incl. 0.81
 * `usage` / `estimatedTokensAfter` / retry fields) into a stable snapshot
 * stored on `AgentRecord.lastCompaction`.
 */
/** Map a Pi `compaction_end` event into an orchestrator snapshot. */
export function buildCompactionSnapshot(event) {
    const tokensBefore = event.result?.tokensBefore ?? 0;
    const tokensAfter = event.result?.estimatedTokensAfter;
    const usageRaw = event.result?.usage;
    const usage = usageRaw
        ? {
            input: usageRaw.input ?? 0,
            output: usageRaw.output ?? 0,
            cacheWrite: usageRaw.cacheWrite ?? 0,
        }
        : undefined;
    let reductionPercent;
    if (tokensAfter !== undefined && tokensBefore > 0) {
        reductionPercent = Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 100);
    }
    return {
        reason: event.reason,
        tokensBefore,
        ...(tokensAfter !== undefined ? { tokensAfter } : {}),
        ...(reductionPercent !== undefined ? { reductionPercent } : {}),
        ...(event.result?.firstKeptEntryId ? { firstKeptEntryId: event.result.firstKeptEntryId } : {}),
        ...(usage ? { usage } : {}),
        aborted: event.aborted,
        ...(event.willRetry !== undefined ? { willRetry: event.willRetry } : {}),
        ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
    };
}
