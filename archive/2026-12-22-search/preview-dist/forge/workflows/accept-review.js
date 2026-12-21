export function createAcceptReviewer(options) {
    return async function reviewAccept(object, taskId, ctx) {
        const reconciler = options.getReconciler();
        if (!ctx.hasUI || !reconciler)
            throw new Error("Trusted interactive review unavailable");
        const sid = ctx.sessionManager.getSessionId();
        const state = options.workflows.getState(sid, object);
        const task = state.swarm?.tasks.find(t => t.id === taskId);
        const attempt = task?.attempts.at(-1);
        if (!task || task.state !== "reported" || !attempt || !task.acceptance.length)
            throw new Error("Task has no reviewable report and criteria");
        const evidence = [];
        for (const criterion of task.acceptance) {
            const answer = await ctx.ui.input(`Independent evidence for: ${criterion}`, "Describe your verification, not the worker report");
            if (!answer?.trim())
                throw new Error("Review cancelled or evidence missing");
            evidence.push(answer.trim());
        }
        const noModification = typeof attempt.checkFailure === "string" && attempt.checkFailure.startsWith("Pre-existing content already satisfied check:");
        const warning = noModification ? `\n\nNo-modification decision: ${attempt.checkFailure}\nAccepting records an explicit trusted no-modification decision.` : "";
        const approved = await ctx.ui.confirm(`Accept ${state.mode} ${object}/${taskId}?`, `Mode: ${state.mode}\nReport:\n${attempt.report ?? ""}\n\nCriteria and independent evidence:\n${task.acceptance.map((c, i) => `${c}: ${evidence[i]}`).join("\n")}${warning}`);
        if (!approved)
            throw new Error("Acceptance cancelled by reviewer");
        const current = options.workflows.getState(sid, object);
        if (current.generation !== state.generation || current.mode !== state.mode)
            throw new Error("Workflow changed during review; review again");
        reconciler.accept(object, taskId, evidence, { trustedDecision: true });
        if (options.autoWakeEnabled())
            options.queueGoalWake(sid);
        return { accepted: true, object, task: taskId, mode: state.mode };
    };
}
