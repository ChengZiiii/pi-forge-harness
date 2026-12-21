import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import type { SubagentScheduler } from "../schedule.js";
export declare function showCreateWizard(ctx: ExtensionCommandContext, pi: ExtensionAPI, manager: AgentManager, scheduler?: SubagentScheduler): Promise<void>;
export declare function showGenerateWizard(ctx: ExtensionCommandContext, targetDir: string, pi: ExtensionAPI, manager: AgentManager, scheduler?: SubagentScheduler): Promise<void>;
export declare function showManualWizard(ctx: ExtensionCommandContext, targetDir: string): Promise<void>;
