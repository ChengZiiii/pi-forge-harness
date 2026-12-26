import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import type { TodoController } from "../todo/controller.js";

export function createTodoTool(controller: TodoController) {
  return defineTool({
    name: "todo",
    label: "Todo",
    description:
      "Per-session checklist, not workflow or approval. " +
      "Actions: create/update/get/delete/list/clear; success returns the ordered snapshot and failure changes nothing. " +
      "For multi-step work, not simple Q&A. It grants no permission and approves no plan. After a session or branch switch, list before updating.",
    promptSnippet: "todo — lightweight task list for multi-step work (does not grant approval or execution).",
    promptGuidelines: [
      "Use todo for multi-step work or a requested checklist, not simple Q&A.",
      "Keep at most one item in_progress, and only after starting it; update status when work changes.",
      "After a session or branch switch, list before updating. Never store secrets; completion is progress, not approval.",
    ],
    exposure: "model-only",
    executionMode: "sequential",
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal("create"),
          Type.Literal("update"),
          Type.Literal("get"),
          Type.Literal("delete"),
          Type.Literal("list"),
          Type.Literal("clear"),
        ],
        { description: "Todo action to perform." },
      ),
      id: Type.Optional(Type.Number({ description: "Positive task id for get/update/delete." })),
      subject: Type.Optional(
        Type.String({ description: "Task title, 1-200 Unicode code points, single line." }),
      ),
      status: Type.Optional(
        Type.Union(
          [Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")],
          { description: "Task status." },
        ),
      ),
      priority: Type.Optional(
        Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")], {
          description: "Task priority.",
        }),
      ),
      activeForm: Type.Optional(
        Type.String({ description: "Optional present-continuous description while in progress." }),
      ),
    }),
    execute: async (_toolCallId, params, signal, _onUpdate, hostCtx) => {
      const outcome = controller.executeTool(params, hostCtx, signal);
      return {
        content: [{ type: "text" as const, text: outcome.text }],
        details: outcome.details as any,
        ...(outcome.isError ? { isError: true } : {}),
      };
    },
  });
}
