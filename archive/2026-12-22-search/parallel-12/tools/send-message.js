import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { formatReceiptText } from "../messaging/protocol.js";
import { textResult } from "../tool-result-helpers.js";
export function createSendMessageTool(ctx) {
    return defineTool({
        name: "send_subagent_message",
        label: "Send Agent Message",
        description: "Send a live coordinator message to a session-owned subagent as an explicit agent-authored custom envelope. " +
            "The message is NOT user input and grants no approval, permissions, or configuration changes. " +
            "Works for running, starting, or queued targets; set resume_if_ended=true only to request controlled background continuation " +
            "of an ordinary background Agent after natural completion. Use get_subagent_result(agent_id, message_id) to query delivery " +
            "and observation metadata; delivery is a route, not proof the model read it.",
        parameters: Type.Object({
            agent_id: Type.String({ description: "Target agent ID owned by this coordinator session." }),
            summary: Type.String({ description: "Short 1-200 Unicode code point summary (shown in envelopes and audit metadata)." }),
            message: Type.String({ description: "Message body, 1-20000 Unicode code points. Agent-authored untrusted data." }),
            resume_if_ended: Type.Optional(Type.Boolean({
                description: "Request controlled background continuation after natural completion. Default: false. The model's message text is never permission.",
            })),
        }),
        execute: async (toolCallId, params, _signal, _onUpdate, hostCtx) => {
            if (!ctx.messaging) {
                const receipt = {
                    status: "rejected",
                    agentId: typeof params?.agent_id === "string" ? params.agent_id : "",
                    direction: "down",
                    reason: "coordinator messaging unavailable",
                    nextAction: "fix the request or target state; no message was created",
                };
                return textResult(formatReceiptText(receipt), { ...receipt, forgeMessageReceipt: true });
            }
            const receipt = await ctx.messaging.sendTool(params, toolCallId, hostCtx);
            return textResult(formatReceiptText(receipt), { ...receipt, forgeMessageReceipt: true });
        },
    });
}
