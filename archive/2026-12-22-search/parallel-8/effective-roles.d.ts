import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AgentSourceCopies } from "./custom-agents.js";
import type { AgentRecord } from "./types.js";
import { type RoleTargetContext } from "./role-targets.js";
export interface EffectiveRole {
    name: string;
    source: "project" | "global" | "builtin";
    description: string;
}
/** Project only the single highest-priority copy. Never retry a lower source on validation failure. */
export declare function projectEffectiveRoles(copies: AgentSourceCopies, context: RoleTargetContext): EffectiveRole[];
export declare function currentTrust(ctx: ExtensionContext, agentDir: string): boolean;
export declare function readEffectiveRoles(pi: ExtensionAPI, ctx: ExtensionContext): {
    roles: EffectiveRole[];
    copies: AgentSourceCopies;
    projectTrusted: boolean;
};
/** Only execution updates the legacy manager's registry, using the very same parsed objects. */
export declare function resolveDispatchRole<T extends ExtensionContext>(pi: ExtensionAPI, ctx: T, requested: string): {
    context: T;
    roles: EffectiveRole[];
    name: undefined;
    preStartCheck?: undefined;
    canResume?: undefined;
} | {
    context: T;
    roles: EffectiveRole[];
    name: string;
    preStartCheck: () => string | void;
    canResume: (record: AgentRecord) => boolean;
};
