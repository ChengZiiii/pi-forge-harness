import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { steerAgent } from "../agent-runner.js";
import { logger } from "../logger.js";
import { formatLifetimeTokens, textResult } from "../tool-result-helpers.js";
import { getSessionContextPercent } from "../usage.js";
export function createSteerTool(ctx) {
    return defineTool({
        name: "steer_subagent",
        label: "Steer Agent",
        description: "Legacy steering entry point: send a coordinator message as an agent-authored custom envelope to a currently running agent. " +
            "The message interrupts after the current tool execution, is not user input or approval, and only works on running agents. " +
            "Prefer send_subagent_message for explicit summaries and resume intent.",
        parameters: Type.Object({
            agent_id: Type.String({
                description: "The agent ID to steer (must be currently running).",
            }),
            message: Type.String({
                description: "Coordinator message body (agent-authored custom envelope, not user input or approval).",
            }),
        }),
        execute: async (toolCallId, params, _signal, _onUpdate, hostCtx) => {
            if (typeof ctx.manager.isDispatchAllowed === "function" && !ctx.manager.isDispatchAllowed()) {
                return textResult("Cannot steer: the runtime gate currently rejects intervention.");
            }
            const record = ctx.manager.getRecord(params.agent_id);
            if (!record) {
                return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
            }
            if (typeof ctx.manager.ownsAgent === "function" && !ctx.manager.ownsAgent(params.agent_id, hostCtx)) {
                return textResult(`Agent "${params.agent_id}" belongs to a different session. Cannot steer.`);
            }
            if (record.status !== "running") {
                return textResult(`Agent "${params.agent_id}" is not running (status: ${record.status}). Cannot steer a non-running agent.`);
            }
            const serviceHarness = typeof ctx.manager.setMessaging === "function";
            if (serviceHarness) {
                if (!ctx.messaging)
                    return textResult("Failed to steer agent: coordinator messaging unavailable.");
                const receipt = await ctx.messaging.legacySteer(params.agent_id, params.message, toolCallId, hostCtx);
                if (receipt.status === "accepted") {
                    const meta = { id: record.id, messageId: receipt.messageId, direction: receipt.direction, phase: receipt.phase, seq: receipt.seq };
                    ctx.hookRegistry
                        .dispatch("subagent:steer", record.id, meta)
                        .catch((err) => { logger.debug(`Hook dispatch error: ${err instanceof Error ? err.message : String(err)}`); });
                    ctx.pi.events.emit("subagents:steered", meta);
                    if (receipt.phase === "pending" || receipt.phase === "queued" || !record.session) {
                        return textResult(`Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`);
                    }
                    const tokens = formatLifetimeTokens(record);
                    const contextPercent = getSessionContextPercent(record.session);
                    const stateParts = [];
                    if (tokens)
                        stateParts.push(tokens);
                    stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`);
                    if (contextPercent !== null)
                        stateParts.push(`context ${Math.round(contextPercent)}% full`);
                    if (record.compactionCount)
                        stateParts.push(`${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`);
                    return textResult(`Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
                        `Current state: ${stateParts.join(" · ")}`);
                }
                if (receipt.status === "unknown") {
                    return textResult(`Failed to steer agent: delivery outcome is unknown (${receipt.reason ?? "host did not confirm submission"}); query before retrying.`);
                }
                return textResult(`Failed to steer agent: ${receipt.reason ?? "message was not accepted"}`);
            }
            // Isolated unit-test mocks have no messaging service to construct; preserve
            // the legacy behavior there only. Production always has `setMessaging`.
            if (!record.session) {
                if (!record.pendingSteers)
                    record.pendingSteers = [];
                record.pendingSteers.push(params.message);
                ctx.pi.events.emit("subagents:steered", { id: record.id });
                return textResult(`Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`);
            }
            try {
                await steerAgent(record.session, params.message);
                ctx.hookRegistry
                    .dispatch("subagent:steer", record.id, { messageId: undefined, phase: "submitted" })
                    .catch((err) => { logger.debug(`Hook dispatch error: ${err instanceof Error ? err.message : String(err)}`); });
                ctx.pi.events.emit("subagents:steered", { id: record.id, phase: "submitted" });
                const tokens = formatLifetimeTokens(record);
                const contextPercent = getSessionContextPercent(record.session);
                const stateParts = [];
                if (tokens)
                    stateParts.push(tokens);
                stateParts.push(`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`);
                if (contextPercent !== null)
                    stateParts.push(`context ${Math.round(contextPercent)}% full`);
                if (record.compactionCount)
                    stateParts.push(`${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}`);
                return textResult(`Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
                    `Current state: ${stateParts.join(" · ")}`);
            }
            catch (err) {
                return textResult(`Failed to steer agent: ${err instanceof Error ? err.message : String(err)}`);
            }
        },
    });
}
