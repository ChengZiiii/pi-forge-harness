import type { ToolContext } from "./context.js";
export declare function createGetResultTool(ctx: ToolContext): import("@earendil-works/pi-coding-agent").ToolDefinition<import("@sinclair/typebox").TObject<{
    agent_id: import("@sinclair/typebox").TString;
    message_id: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TString>;
    wait: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TBoolean>;
    verbose: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TBoolean>;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;
