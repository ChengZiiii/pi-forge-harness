import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SlashRole } from "./slash-candidates.js";
export interface SlashMenuDependencies {
    /** Live main-session readiness, including declaration compatibility. */
    enabled(): boolean;
    /** Same effective snapshot as Agent; return [] if the tool is unavailable. */
    roles(): readonly SlashRole[];
}
type Commands = Pick<ExtensionAPI, "getCommands" | "getActiveTools">;
/** One controller per extension, installed only after the primary session is ready. */
export declare function createContextualSlashMenu(pi: Commands & Pick<ExtensionAPI, "on">): {
    install: (ctx: ExtensionContext, deps: SlashMenuDependencies) => void;
    dispose: () => void;
};
export {};
