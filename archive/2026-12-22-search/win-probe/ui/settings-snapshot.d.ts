import type { AgentManager } from "../agent-manager.js";
import type { SettingsGetters, SubagentsSettings } from "../settings.js";
/**
 * Build a settings snapshot for persistence. This is the runtime effective
 * view; callers decide which scope receives a given edit by stable entry id.
 * Legacy orchestrationMode is intentionally not written back (read-only compat).
 */
export declare function buildSettingsSnapshot(manager: AgentManager, getters: SettingsGetters): SubagentsSettings;
