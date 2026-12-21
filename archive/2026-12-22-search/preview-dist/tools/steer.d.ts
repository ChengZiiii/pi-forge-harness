import type { ToolContext } from "./context.js";
export declare function createSteerTool(ctx: ToolContext): import("@earendil-works/pi-coding-agent").ToolDefinition<import("@sinclair/typebox").TObject<{
    agent_id: import("@sinclair/typebox").TString;
    message: import("@sinclair/typebox").TString;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;
