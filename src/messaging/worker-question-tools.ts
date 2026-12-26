import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { ANSWER_WORKER_QUESTION_TOOL_NAME } from "./worker-questions.js";
interface CoordinatorAnswerPort {
  answerWorkerQuestion(questionId: string, answer: string, hostCtx: unknown): { accepted: boolean; reason?: string };
}

/** Host integration may expose this tool only to the original coordinator session. */
export function createAnswerWorkerQuestionTool(messaging: CoordinatorAnswerPort) {
  return defineTool({
    name: ANSWER_WORKER_QUESTION_TOOL_NAME,
    label: "Answer Worker Question",
    description: "Answer one currently pending blocking Worker question by its exact question ID. This only returns data to that existing Worker tool call; it does not grant approval, authorization, or acceptance.",
    parameters: Type.Object({
      question_id: Type.String({ description: "Exact ID returned by the pending-question list." }),
      answer: Type.String({ description: "Answer text to return to the waiting Worker (1-20000 Unicode code points)." }),
    }),
    execute: async (_toolCallId, params, _signal, _onUpdate, hostCtx) => {
      if (_signal?.aborted) return { content: [{ type: "text" as const, text: "Worker question answer cancelled." }], details: { status: "cancelled" } };
      const input = params as { question_id?: unknown; answer?: unknown };
      if (typeof input?.question_id !== "string" || !input.question_id.trim() || typeof input.answer !== "string") {
        return { content: [{ type: "text" as const, text: "Worker question answer rejected: question_id and answer are required." }], details: { status: "rejected" } };
      }
      const result = messaging.answerWorkerQuestion(input.question_id, input.answer, hostCtx);
      return {
        content: [{ type: "text" as const, text: result.accepted ? `Answered Worker question ${input.question_id}.` : `Worker question answer rejected: ${result.reason ?? "not found or no longer active"}` }],
        details: { status: result.accepted ? "answered" : "rejected", questionId: input.question_id },
      };
    },
  });
}
