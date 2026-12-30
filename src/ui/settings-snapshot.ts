import type { AgentManager } from "../agent-manager.js";
import {
  getAnimationStyle,
  getSchedulingPreference,
  isSchedulingBlocked,
  getDashboardRefreshInterval,
  getPromptCompressionLevel,
  getUiStyle,
  isShowActivityStream,
  isShowAgentTopWidget,
  isShowTokenUsage,
  isShowTurnProgress,
  isComputerUseEnabled,
} from "../agent-registry.js";
import { getLanguage } from "../i18n.js";
import type { SettingsGetters, SubagentsSettings } from "../settings.js";

/**
 * Build a settings snapshot for persistence. This is the runtime effective
 * view; callers decide which scope receives a given edit by stable entry id.
 * Legacy orchestrationMode is intentionally not written back (read-only compat).
 */
export function buildSettingsSnapshot(manager: AgentManager, getters: SettingsGetters): SubagentsSettings {
  return {
    // Personal concurrency preferences never belong in project patches.
    perAgentTokenLimit: manager.getPerAgentTokenLimit(),
    ...manager.getSessionLimits(),
    // 0 = unlimited — per SubagentsSettings.defaultMaxTurns docstring and
    // normalizeMaxTurns() in agent-runner.ts (which maps 0 → undefined).
    defaultMaxTurns: getters.getDefaultMaxTurns() ?? 0,
    graceTurns: getters.getGraceTurns(),
    maxEndHookRevisions: getters.getMaxEndHookRevisions(),
    defaultJoinMode: getters.getDefaultJoinMode(),
    schedulingEnabled: isSchedulingBlocked() ? getSchedulingPreference() : getters.isSchedulingEnabled(),
    animationStyle: getAnimationStyle(),
    uiStyle: getUiStyle(),
    dashboardRefreshInterval: getDashboardRefreshInterval(),
    promptCompressionLevel: getPromptCompressionLevel(),
    showActivityStream: isShowActivityStream(),
    showTokenUsage: isShowTokenUsage(),
    showTurnProgress: isShowTurnProgress(),
    showAgentTopWidget: isShowAgentTopWidget(),
    computerUse: isComputerUseEnabled(),
    progressiveToolDisclosure: false,
    language: getLanguage(),
  };
}
