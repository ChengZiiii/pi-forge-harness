import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EffectiveRole } from "../effective-roles.js";
import { type createAgentTool } from "./agent.js";
/** Bind once, before registerTool. Never register/activate tools or rewrite a request. */
export declare function bindAgentCatalog(pi: ExtensionAPI, tool: ReturnType<typeof createAgentTool>, ready: () => boolean): {
    enabled: (ctx: ExtensionContext) => boolean;
    roles: (ctx: ExtensionContext) => EffectiveRole[];
};
