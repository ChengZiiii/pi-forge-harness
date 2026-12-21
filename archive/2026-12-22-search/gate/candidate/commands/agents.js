import { getDefaultJoinMode, isComputerUseEnabled, isSchedulingEnabled, setComputerUseEnabled, setDefaultJoinMode, setSchedulingEnabled } from "../agent-registry.js";
import { getLanguage, setLanguage } from "../i18n.js";
import { getDefaultMaxTurns, getGraceTurns, getMaxEndHookRevisions, setDefaultMaxTurns, setGraceTurns, setMaxEndHookRevisions } from "../agent-runner.js";
import { showAgentsMenu } from "../output-handler.js";
/**
 * Read-side accessors for the /agents menu. Snapshot of the current runtime
 * state — passed as a single object so the menu signature stays stable when
 * new menu-editable settings are added.
 */
const settingsGetters = {
    getDefaultMaxTurns,
    getGraceTurns,
    getMaxEndHookRevisions,
    getDefaultJoinMode,
    isSchedulingEnabled,
    isComputerUseEnabled,
    getLanguage,
};
/** Write-side counterpart of `settingsGetters`. */
const settingsSetters = {
    setDefaultMaxTurns,
    setGraceTurns,
    setMaxEndHookRevisions,
    setDefaultJoinMode,
    setSchedulingEnabled,
    setComputerUseEnabled,
    setLanguage,
};
export function registerAgentsCommand(pi, manager, scheduler, agentActivity, swarmJoin, 
/** Refresh AGENT TOP immediately after menu toggles (UI-layer, not registry). */
onAgentTopWidgetToggle, 
/** Session-scoped coordinator messaging service for dashboard steering. */
messaging, 
/** Narrow read-only overview snapshot provider owned by extension-main. */
overview) {
    pi.registerCommand("agents", {
        description: "Manage agents",
        handler: async (_args, ctx) => {
            await showAgentsMenu(ctx, {
                pi,
                manager,
                scheduler,
                agentActivity,
                swarmJoin: swarmJoin ?? null,
                settingsGetters,
                settingsSetters,
                onAgentTopWidgetToggle,
                messaging,
                overview,
            });
        },
    });
}
