import type { ToolContext } from "./context.js";
export declare function createSendMessageTool(ctx: ToolContext): import("@earendil-works/pi-coding-agent").ToolDefinition<import("@sinclair/typebox").TObject<{
    agent_id: import("@sinclair/typebox").TString;
    summary: import("@sinclair/typebox").TString;
    message: import("@sinclair/typebox").TString;
    resume_if_ended: import("@sinclair/typebox").TOptional<import("@sinclair/typebox").TBoolean>;
}>, unknown, any> & import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>;
