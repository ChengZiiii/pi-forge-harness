/**
 * output-handler.ts — Entry point for the /agents command.
 *
 * The first screen is a single standard `ctx.ui.select` with a plain-text
 * three-line summary and six stable options, shared by native TUI and RPC
 * clients (e.g. FrostPi). Category pages reuse existing focused modules under
 * src/ui/ and degrade explicitly when a host cannot render custom components.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "./agent-manager.js";
import type { CoordinatorMessaging } from "./messaging/service.js";
import type { SubagentScheduler } from "./schedule.js";
import type { SettingsGetters, SettingsSetters } from "./settings.js";
import { type SwarmCoordinator } from "./swarm-join.js";
import type { AgentActivity } from "./ui/agent-ui-types.js";
import { type AgentsOverviewSource } from "./agents-overview.js";
/** Dependencies injected into the agents menu so callers don't pass 11 positional args. */
export interface AgentsMenuDeps {
    pi: ExtensionAPI;
    manager: AgentManager;
    scheduler: SubagentScheduler;
    agentActivity: Map<string, AgentActivity>;
    /**
     * Optional swarm coordinator — present when the swarm peer is wired in
     * (default for `index.ts`). The health check uses it to surface swarm
     * counts + delivery totals; the rest of the menu ignores it. Absent
     * (e.g. in unit tests that build a minimal `AgentsMenuDeps`) the
     * health report marks the swarm section as "not configured".
     */
    swarmJoin?: SwarmCoordinator | null;
    /**
     * Read-side accessors for the settings that the /agents menu can change
     * (default max turns, grace turns, join mode, scheduling).
     */
    settingsGetters: SettingsGetters;
    /** Write-side counterpart of `settingsGetters`. */
    settingsSetters: SettingsSetters;
    /** UI-layer refresh after Agent top widget toggle (keeps registry free of UI hooks). */
    onAgentTopWidgetToggle?: () => void;
    /** Session-scoped coordinator messaging service for dashboard steering. */
    messaging?: CoordinatorMessaging;
    /** Narrow read-only snapshot provider injected by extension-main. */
    overview?: AgentsOverviewSource;
}
/**
 * Display the lightweight agents overview. One select per display; category
 * returns refresh the overview once; overview cancel ends the command.
 */
export declare function showAgentsMenu(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): Promise<void>;
