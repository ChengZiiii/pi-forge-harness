import { SETTINGS_DEFAULTS } from "./settings-defaults.js";

/**
 * Default max turns. undefined = unlimited.
 * Data-driven default (2026-08-10, 268-session eval): workers without an
 * explicit budget ran to the 10min duration quota (DEFAULT_MAX_DURATION_MS)
 * and were aborted with no final report — 40/43 subagent aborts in the
 * eval were exactly that. A finite default turns the duration kill into a
 * soft-limit steer (with graceTurns of headroom for the report) so workers
 * always return an end report instead of dying silently.
 * 30 turns ≈ 4-8 min at typical model turn cost; oversize tasks should
 * pass an explicit max_turns instead of relying on the ceiling.
 */
let defaultMaxTurns: number | undefined = SETTINGS_DEFAULTS.defaultMaxTurns;

/** Additional turns allowed after the soft limit steer message. */
let graceTurns: number = SETTINGS_DEFAULTS.graceTurns;

/**
 * Max revision turns after a blocking `subagent:end` hook.
 * 0 = fail closed immediately (no revision). Fresh-install default keeps
 * end hooks observational unless a quality gate opts into revisions.
 */
let maxEndHookRevisions: number = SETTINGS_DEFAULTS.maxEndHookRevisions;

export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || typeof n !== "number" || Number.isNaN(n) || !Number.isFinite(n) || n === 0) return undefined;
  return Math.max(1, Math.floor(n));
}

export function getDefaultMaxTurns(): number | undefined {
  return defaultMaxTurns;
}

export function setDefaultMaxTurns(n: number | undefined): void {
  defaultMaxTurns = normalizeMaxTurns(n);
}

export function getGraceTurns(): number {
  return graceTurns;
}

export function setGraceTurns(n: number): void {
  graceTurns = Math.max(1, n);
}

export function getMaxEndHookRevisions(): number {
  return maxEndHookRevisions;
}

/** Clamp end-hook revision budget to a safe finite 0..10 range (NaN/Inf → 0). */
export function clampMaxEndHookRevisions(n: number): number {
  return Number.isFinite(n) ? Math.max(0, Math.min(10, Math.trunc(n))) : 0;
}

export function setMaxEndHookRevisions(n: number): void {
  maxEndHookRevisions = clampMaxEndHookRevisions(n);
}

/** Capture before queueing or async startup. Keep 0 distinct from a missing fallback. */
export function captureDispatchBudget() {
  return { defaultMaxTurns: defaultMaxTurns ?? 0, graceTurns, maxEndHookRevisions };
}
