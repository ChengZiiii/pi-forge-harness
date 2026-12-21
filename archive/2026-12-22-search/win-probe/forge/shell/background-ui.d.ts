/**
 * background-ui.ts — Runtime management view for approved background commands.
 *
 * Reached from /agents → Runs → Background commands. Every read and stop is
 * scoped to the calling session's own tasks; other sessions' task ids are not
 * visible or operable. Rows and details show safe summaries, bounded output
 * tails and verified status only (never full commands, env or raw output).
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { BackgroundManagerPort } from "./background-contract.js";
export declare function showBackgroundCommandsMenu(ctx: ExtensionCommandContext, manager: BackgroundManagerPort): Promise<void>;
