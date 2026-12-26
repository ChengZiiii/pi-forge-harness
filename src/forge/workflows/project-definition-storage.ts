import { createHash } from "node:crypto";

export type ProjectDefinitionClaimState = "active" | "unknown" | "released";
export type ProjectDefinitionClaimRecord = {
  state: ProjectDefinitionClaimState;
  session: string;
  executionId: string;
  ownerRunId?: string;
  updatedAt?: number;
  reconciliationDigest?: string;
  reconciledAt?: number;
};
export type ProjectDefinitionClaimTransition =
  | { claimed: true; state: "active"; value: ProjectDefinitionClaimRecord; unchanged: boolean }
  | { claimed: false; state: "active" | "unknown"; reason: string };

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Parse only the durable claim envelope; malformed records are never treated as free. */
export function readProjectDefinitionClaim(value: string): ProjectDefinitionClaimRecord | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if ((record.state !== "active" && record.state !== "unknown" && record.state !== "released")
    || !nonEmpty(record.session) || !nonEmpty(record.executionId)
    || (record.ownerRunId !== undefined && !nonEmpty(record.ownerRunId))
    || (record.updatedAt !== undefined && (!Number.isSafeInteger(record.updatedAt) || Number(record.updatedAt) < 0))
    || (record.reconciliationDigest !== undefined && (typeof record.reconciliationDigest !== "string" || !/^[a-f0-9]{64}$/i.test(record.reconciliationDigest)))
    || (record.reconciledAt !== undefined && (!Number.isSafeInteger(record.reconciledAt) || Number(record.reconciledAt) < 0))) return undefined;
  return {
    state: record.state,
    session: record.session,
    executionId: record.executionId,
    ...(typeof record.ownerRunId === "string" && record.ownerRunId.trim() ? { ownerRunId: record.ownerRunId } : {}),
    ...(typeof record.updatedAt === "number" ? { updatedAt: record.updatedAt } : {}),
    ...(typeof record.reconciliationDigest === "string" ? { reconciliationDigest: record.reconciliationDigest.toLowerCase() } : {}),
    ...(typeof record.reconciledAt === "number" ? { reconciledAt: record.reconciledAt } : {}),
  };
}

/** Calculate a claim transition inside the ledger transaction that persists it. */
export function claimProjectDefinitionRecord(
  current: ProjectDefinitionClaimRecord | undefined,
  session: string,
  executionId: string,
  ownerRunId: string,
  now: number,
): ProjectDefinitionClaimTransition {
  if (current?.state === "active" && current.session === session && current.executionId === executionId) {
    if (current.ownerRunId !== undefined && current.ownerRunId !== ownerRunId) {
      return { claimed: false, state: "active", reason: "project definition claim belongs to a different session run" };
    }
    return {
      claimed: true, state: "active",
      value: current.ownerRunId ? current : { ...current, ownerRunId },
      unchanged: current.ownerRunId === ownerRunId,
    };
  }
  if (current?.state === "active" || current?.state === "unknown") {
    return {
      claimed: false,
      state: current.state,
      reason: "project definition already has an active or uncertain execution; it requires reconciliation of the original run before reuse",
    };
  }
  return {
    claimed: true,
    state: "active",
    value: { state: "active", session, executionId, ownerRunId, updatedAt: now },
    unchanged: false,
  };
}

/** Match terminal updates to the exact owner; uncertainty cannot be released implicitly. */
export function settleProjectDefinitionRecord(
  current: ProjectDefinitionClaimRecord | undefined,
  session: string,
  executionId: string,
  ownerRunId: string,
  state: "released" | "unknown",
  now: number,
): ProjectDefinitionClaimRecord | undefined {
  if (!current || current.session !== session || current.executionId !== executionId || (current.ownerRunId !== undefined && current.ownerRunId !== ownerRunId)) return undefined;
  if (current.state === state) return current;
  if (current.state !== "active") return undefined;
  return { state, session, executionId, ownerRunId: current.ownerRunId ?? ownerRunId, updatedAt: now };
}

/** Resolve only a matching unknown claim with explicit independent evidence. */
export function reconcileProjectDefinitionRecord(
  current: ProjectDefinitionClaimRecord | undefined,
  session: string,
  executionId: string,
  ownerRunId: string,
  evidence: string,
  now: number,
): ProjectDefinitionClaimRecord | undefined {
  if (!current || current.state !== "unknown" || current.session !== session || current.executionId !== executionId || (current.ownerRunId !== undefined && current.ownerRunId !== ownerRunId) || !nonEmpty(evidence)) return undefined;
  const reconciliationDigest = createHash("sha256").update(evidence.trim()).digest("hex");
  return { state: "released", session, executionId, ownerRunId: current.ownerRunId ?? ownerRunId, updatedAt: now, reconciledAt: now, reconciliationDigest };
}
