import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import type { CoordinatorMessaging } from "../messaging/service.js";
import type { AgentsOverviewSource } from "../agents-overview.js";
import type { SubagentScheduler } from "../schedule.js";
import type { SwarmCoordinator } from "../swarm-join.js";
import type { AgentActivity } from "../ui/agent-ui-types.js";
export declare function registerAgentsCommand(pi: ExtensionAPI, manager: AgentManager, scheduler: SubagentScheduler, agentActivity: Map<string, AgentActivity>, swarmJoin?: SwarmCoordinator | null, 
/** Refresh AGENT TOP immediately after menu toggles (UI-layer, not registry). */
onAgentTopWidgetToggle?: () => void, 
/** Session-scoped coordinator messaging service for dashboard steering. */
messaging?: CoordinatorMessaging, 
/** Narrow read-only overview snapshot provider owned by extension-main. */
overview?: AgentsOverviewSource): void;
