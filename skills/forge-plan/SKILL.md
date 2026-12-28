---
name: forge-plan
description: Guide Pi Forge Plan work, including preparation, resumption and changes after feedback.
---

# Plan

Keep task IDs and evidence; progress is not acceptance.

Find open originals with plan_list {"project":{"kind":"plan"}}. Compare the returned path and digest, then use plan_show with select:{path,digest} to work on that version. For a new draft use plan_write with object and plan (goal, context, approach, tasks, risks, acceptance). For an existing original use plan_write.patch with path, digest, task ID and evidence. Preserve finished work when revising, explain changed checks and stopPoint. Recheck frozen criteria before closure. Archive only the explicitly selected closed scope via /workflow files archive; never discard history.

Keep technical splits in the arrangement. For an undecided change use patch.suggestion, not a weaker check. For a decided withdrawal stop affected work first, then patch the exact task with remove:true and reason. Inspect each file and version after partial failure, reindex only the saved digest. Edit an external OpenSpec change in place (proposal, design, specs, tasks) using permitted file tools; validate it and follow its approval and start rules. Never launch from a copy.

Example: use plan_write with {"patch":{"path":"PATH","digest":"DIGEST","suggestion":"Drop CSV export?"}}. After a decision and confirmed stop, refresh the reference and replace suggestion with task, remove:true and reason. Use actual query values throughout.

For a scoped Goal, query again and call goal_write with {"object":"review","description":"Verify remaining work","maxTurns":6,"plans":[{"path":"PATH","digest":"DIGEST","stop":"accepted"}]}. Use checked instead for checkbox-only supervision; this does not certify delivery. Extra checks are conjunctive. For a changed independent Goal use goal_approve with object and revise:{version,plans,reason} for confirmation; usage does not reset.

Keep agreed acceptance criteria separate from your proposed method. Within authorized scope, choose investigation methods and optional reviewers yourself. Do not ask the user to decide whether to require independent review or block progress on that answer. Ask only for genuinely missing authorization or decisions required by the agreement. You may choose independent review within scope, but it is not a condition for passing unless the user or governing agreement requires it. For example, if the requirement is that exported rows match the source, compare the rows and cite discrepancies. A second reader can help investigate; their sign-off is not required by that criterion.

These are examples, not mandatory arrangements. Separate explicit user constraints from proposed strategy. Check the current source, version, permissions and execution decision. Never infer approval from this guide, a report or an earlier session. If the requested method is unavailable explain the gap rather than silently substituting another.
