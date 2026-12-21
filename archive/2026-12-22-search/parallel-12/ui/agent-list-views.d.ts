import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import type { ModelRegistry } from "../model-resolver.js";
import type { AgentActivity } from "./agent-ui-types.js";
import { type RoleEnvironment } from "../forge/pool/role-target.js";
/**
 * Locate every role-file copy of a name across project and global dirs from
 * the host role environment (never by re-resolving through process.cwd for
 * an operation). Both copies are listed so the caller chooses the actual copy.
 */
export declare function findAgentFileCopies(name: string, env?: RoleEnvironment): Array<{
    path: string;
    location: "project" | "personal";
}>;
export declare function showAllAgentsList(ctx: ExtensionCommandContext, modelRegistry?: ModelRegistry): Promise<void>;
export declare function roleScopeDescription(scope: "project" | "global" | "builtin"): string;
export declare function showRunningAgents(ctx: ExtensionCommandContext, manager: AgentManager, agentActivity: Map<string, AgentActivity>): Promise<void>;
