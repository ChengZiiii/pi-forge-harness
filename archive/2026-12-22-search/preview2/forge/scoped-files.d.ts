import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Claim } from "./ledger.js";
type PreparedClaim = Claim & {
    dev: bigint;
    ino: bigint;
    missing?: boolean;
};
type Prepared = {
    readonly root: string;
    readonly claims: PreparedClaim[];
};
export declare function prepareScopedFiles(cwd: string, claims: readonly Claim[]): Prepared;
export declare function scopedFileTools(cwd: string, prepared: Prepared, names: readonly string[]): (ToolDefinition<import("@sinclair/typebox").TObject<{
    path: import("@sinclair/typebox").TString;
    offset: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TNumber>;
    limit: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TNumber>;
}>, unknown, any> | ToolDefinition<import("@sinclair/typebox").TObject<{
    path: import("@sinclair/typebox").TString;
    content: import("@sinclair/typebox").TString;
}>, unknown, any> | ToolDefinition<import("@sinclair/typebox").TObject<{
    path: import("@sinclair/typebox").TString;
    edits: import("@sinclair/typebox").TArray<import("@sinclair/typebox").TObject<{
        oldText: import("@sinclair/typebox").TString;
        newText: import("@sinclair/typebox").TString;
    }>>;
}>, unknown, any>)[];
export {};
