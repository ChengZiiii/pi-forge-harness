import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../types.js";
/** Eject a built-in definition into an editable override draft (safe store). */
export declare function ejectAgent(ctx: ExtensionCommandContext, name: string, _cfg?: AgentConfig): Promise<void>;
/** Disable a role via structured document update or protected built-in stub. */
export declare function disableAgent(ctx: ExtensionCommandContext, name: string): Promise<void>;
/** Enable a role via structured document update (deleting only pure disabled stubs). */
export declare function enableAgent(ctx: ExtensionCommandContext, name: string): Promise<void>;
