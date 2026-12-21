import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type SearchInput, type SearchKind } from "./search-authorized.js";
export { runCheck, runChecks, outcomesAllOk, formatOutcomes } from "./run-check.js";
export type { CheckItem, CheckOutcome } from "./run-check.js";
type SearchOptions = {
    rgPath?: string;
    timeoutMs?: number;
    engine?: "builtin-js" | "auto";
    fastPath?: boolean;
};
/** Runs the same authorized traversal for Pi and for isolated integration tests. */
export declare function runForgeSearch(kind: SearchKind, input: SearchInput, cwd: string, callId: string, assert: (input: unknown, signal?: AbortSignal) => Promise<void>, external?: AbortSignal, options?: SearchOptions): Promise<import("./search-results.js").SearchResult>;
/** Independent search coverage switch: off means Pi native grep/find stay in charge. */
export declare function forgeSearchEnabled(): boolean;
export declare function registerForgeTools(pi: ExtensionAPI): void;
