import { isDeepStrictEqual } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../../current-trust.js";
import { confirmWorkflowScope } from "../../ui/workflow-preview.js";

export interface AcceptReviewWorkflows {
  getState(sessionId: string, object: string): {
    mode: string;
    generation: number;
    ownerEpoch?: number; executionAuthorization?: unknown; paused?: boolean; stopped?: boolean;
    swarm?: { tasks: Array<{ id: string; acceptance: string[]; state: string; attempts: Array<{ report?: string; checkFailure?: string }> }> };
  };
}

export interface AcceptReviewOptions {
  workflows: AcceptReviewWorkflows;
  getReconciler: () => { accept(object: string, taskId: string, evidence: string[], options: { trustedDecision: true }): void } | undefined;
  queueGoalWake: (sessionId: string) => void;
  autoWakeEnabled: () => boolean;
}

export function createAcceptReviewer(options: AcceptReviewOptions) {
  return async function reviewAccept(object: string, taskId: string, ctx: ExtensionContext): Promise<{ accepted: true; object: string; task: string; mode: string }> {
    const reconciler = options.getReconciler();
    const sid = ctx.sessionManager.getSessionId();
    const ownerProject = ctx.cwd;
    const requireTrusted = () => {
      if (!ctx.hasUI || typeof ownerProject !== "string" || ctx.cwd !== ownerProject || ctx.sessionManager.getSessionId() !== sid || !currentTrust(ctx)) {
        throw new Error("Trusted interactive review unavailable");
      }
    };
    requireTrusted();
    if (!reconciler) throw new Error("Trusted interactive review unavailable");
    const state = options.workflows.getState(sid, object);
    const task = state.swarm?.tasks.find(t => t.id === taskId);
    const attempt = task?.attempts.at(-1);
    if (!task || task.state !== "reported" || !attempt || !task.acceptance.length) throw new Error("Task has no reviewable report and criteria");
    const evidence: string[] = [];
    for (const criterion of task.acceptance) {
      const answer = await ctx.ui.input(`Independent evidence for: ${criterion}`, "Describe your verification, not the worker report");
      if (!answer?.trim()) throw new Error("Review cancelled or evidence missing");
      requireTrusted();
      evidence.push(answer.trim());
    }
    const noModification = typeof attempt.checkFailure === "string" && attempt.checkFailure.startsWith("Pre-existing content already satisfied check:");
    const warning = noModification ? `\n\nNo-modification decision: ${attempt.checkFailure}\nAccepting records an explicit trusted no-modification decision.` : "";
    const approved = await confirmWorkflowScope(ctx, `Accept ${state.mode} ${object}/${taskId}?`, `Mode: ${state.mode}\nReport:\n${attempt.report ?? ""}\n\nCriteria and independent evidence:\n${task.acceptance.map((c, i) => `${c}: ${evidence[i]}`).join("\n")}${warning}`, () => {
      try { requireTrusted(); return true; } catch { return false; }
    });
    if (!approved) throw new Error("Acceptance cancelled by reviewer");
    requireTrusted();
    const current = options.workflows.getState(sid, object);
    if (current.mode !== state.mode || current.ownerEpoch !== state.ownerEpoch || current.paused !== state.paused || current.stopped !== state.stopped ||
        !isDeepStrictEqual(current.executionAuthorization, state.executionAuthorization) ||
        !isDeepStrictEqual(current.swarm?.tasks.find(t => t.id === taskId), task)) throw new Error("Workflow changed during review; review again");
    requireTrusted();
    reconciler.accept(object, taskId, evidence, { trustedDecision: true });
    if (options.autoWakeEnabled()) options.queueGoalWake(sid);
    return { accepted: true, object, task: taskId, mode: state.mode };
  };
}
