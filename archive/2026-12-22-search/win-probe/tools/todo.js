import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
export function createTodoTool(controller) {
    return defineTool({
        name: "todo",
        label: "Todo",
        description: "Maintain a lightweight per-session task list for multi-step work without creating a workflow object or approval. " +
            "Actions: create(subject, optional status/priority/activeForm), update(id plus at least one field), get(id), delete(id), list, clear. " +
            "Every successful call returns the full ordered task snapshot; failed calls change nothing. " +
            "Use it for multi-step tasks or when the user asks for a checklist; skip it for simple Q&A. " +
            "It does not grant permissions, approve plans, or advance goals/workflows.",
        promptSnippet: "todo — lightweight task list for multi-step work (does not grant approval or execution).",
        promptGuidelines: [
            "Use todo to track multi-step tasks or when the user explicitly asks for a checklist; skip it for simple questions.",
            "Mark at most one item in_progress, and only after actually starting it; update status as soon as work changes.",
            "After resuming a session or switching branches, call todo with action \"list\" before updating items.",
            "Never put secrets or sensitive data in todo subjects or activeForm text.",
            "Completing a todo item is progress tracking only; it does not approve a plan, satisfy a goal check, or authorize any workflow action.",
        ],
        exposure: "model-only",
        executionMode: "sequential",
        parameters: Type.Object({
            action: Type.Union([
                Type.Literal("create"),
                Type.Literal("update"),
                Type.Literal("get"),
                Type.Literal("delete"),
                Type.Literal("list"),
                Type.Literal("clear"),
            ], { description: "Todo action to perform." }),
            id: Type.Optional(Type.Number({ description: "Positive task id for get/update/delete." })),
            subject: Type.Optional(Type.String({ description: "Task title, 1-200 Unicode code points, single line." })),
            status: Type.Optional(Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")], { description: "Task status." })),
            priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")], {
                description: "Task priority.",
            })),
            activeForm: Type.Optional(Type.String({ description: "Optional present-continuous description while in progress." })),
        }),
        execute: async (_toolCallId, params, signal, _onUpdate, hostCtx) => {
            const outcome = controller.executeTool(params, hostCtx, signal);
            return {
                content: [{ type: "text", text: outcome.text }],
                details: outcome.details,
                ...(outcome.isError ? { isError: true } : {}),
            };
        },
    });
}
