import { join } from "node:path";

/** Scalar initial state shared by consumers and full loads, never a save payload. */
export const SETTINGS_DEFAULTS = Object.freeze({
  maxConcurrent: 3,
  perAgentTokenLimit: 0,
  maxAgentsPerSession: 0,
  maxTotalTurnsPerSession: 0,
  defaultMaxTurns: 30,
  graceTurns: 5,
  maxEndHookRevisions: 0,
  defaultJoinMode: "smart",
  orchestrationMode: "single",
  schedulingEnabled: true,
  animationStyle: "orchestrator",
  uiStyle: "premium",
  showActivityStream: true,
  showTokenUsage: true,
  showTurnProgress: true,
  showAgentTopWidget: true,
  dashboardRefreshInterval: 750,
  promptCompressionLevel: "balanced",
  debugCapture: false,
  computerUse: false,
} as const);

export function defaultDebugProjectPath(cwd: string): string {
  return join(cwd, ".pi", "subagent-debug");
}
