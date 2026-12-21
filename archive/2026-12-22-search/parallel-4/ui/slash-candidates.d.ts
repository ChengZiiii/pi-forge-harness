import { type ExtensionAPI, type ExtensionContext, type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
export interface SlashRole {
    name: string;
    source: "builtin" | "global" | "project";
}
export interface SlashQuery {
    start: number;
    term: string;
    initial: boolean;
}
/** Offsets are UTF-16 like Pi's cursor, never terminal display columns. */
export declare function slashQuery(lines: string[], line: number, col: number): SlashQuery | undefined;
export interface Mention extends SlashRole {
    kind: "role" | "skill";
    path?: string;
}
export declare function mentionText(item: Mention): string;
export declare function mentionDescription(item: Mention): string;
/** Prefer the host's structured generation. Only the cold start may use
 * bounded command-file metadata plus the canonical host-rendered suffix. */
export declare function visibleSkills(pi: Pick<ExtensionAPI, "getCommands" | "getActiveTools">, ctx: ExtensionContext, trusted: boolean, native: readonly AutocompleteItem[], options?: NormalizedBuildSystemPromptOptions): Mention[];
export declare function matchesQuery(item: Mention, term: string): boolean;
