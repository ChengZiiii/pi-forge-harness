import { type ExtensionAPI, type ExtensionContext, type ToolDefinition, type BashToolDetails } from "@earendil-works/pi-coding-agent";
interface BashOwner {
    parent?: ExtensionContext;
    worker?: string;
    ownerSignal?: AbortSignal;
    remainingMs?: () => number;
    shellPath?: string;
    commandPrefix?: string;
}
declare const parameters: import("@sinclair/typebox").TObject<{
    command: import("@sinclair/typebox").TString;
    timeout: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TNumber>;
    run_in_background: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TBoolean>;
}>;
export declare function boundedBash(cwd: string, owner?: BashOwner): ToolDefinition<typeof parameters, BashToolDetails | undefined>;
export declare function bindBash(pi: ExtensionAPI): void;
export {};
