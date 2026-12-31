---
name: forge-plan
description: Guide Pi Forge Plan work, including preparation, resumption and changes after feedback.
---

# Plan

Write for someone who has the project but none of this conversation. When the request is clear, inspect the relevant sources and plan directly. Ask a brief question only if a missing decision would change the plan materially. For planning only, save the draft, check the actual file receipt, summarize the scope and path, then stop. Do not implement, dispatch execution tasks, change mode or seek execution approval.

Explain the objective and context, assumptions, constraints and non-goals. Describe the approach and important trade-offs. Identify the actual files, sections or other materials affected. Break the work into independently understandable steps with dependencies, a way to verify each result and what success looks like. For code, include relevant commands checked against the project. Mark unknowns for investigation rather than inventing paths, commands or results. Include real risks, open decisions, evidence so far, the stopping point and next action. Adapt to the task: these are writing guidelines, not mandatory sections, time boxes, tests or commits.

Use `workflow_create` with `kind:"plan"`, `title`, `goal` and relevant fields such as `context`, `approach`, `tasks:[{text}]`, `risks`, `acceptance` and `stopPoint`. Write `risks` as a single string. Put `acceptance` on the Plan, not each task; include any step-specific check in the task text. Use `stopPoint` for the next action, not Goal-only `stopConditions`. Forge supplies the document structure and IDs. No Plan Mode is needed for a project draft. In explicit Plan Mode follow its own writing controls.

Find existing originals with `workflow_list` (`kind:"plan"`); compare sources and `workflow_show` the selected path. Reading is not selection or approval. Resume from the actual scope, evidence and open items; do not replay work. For ordinary execution use the user's current decision and method, not managed Plan approval. Keep the user's criteria separate from your choices of implementation and optional review. Do not require independent review unless the agreement calls for it.

Use `workflow_update` with the current path and digest. Example patch: `{"tasks":[{"id":"TASK_ID","done":true,"evidence":["brief.md:4 matches the signed date"]}],"stopPoint":"Next: verify totals"}`. Substitute actual IDs and evidence. Use the returned digest for the next change. Preserve unaffected work. Checkboxes are progress, not acceptance. Record an undecided withdrawal as feedback, not a weaker check. Once decided, stop affected work and verify its state, then patch `tasks:[{id,remove:true}]` with a reason. Keep technical splits in the arrangement. Edit external OpenSpec changes in place, validate them and follow their own approval and start rules; never execute a copy.

After partial failure check which files were saved; never repeat dispatch to repair a note. Once all tasks are verified, record document closure separately with `closed:true` and `results` in the patch. `workflow_archive` applies only to the selected eligible original and preserves history. Neither operation settles a managed run.

Only for requested supervision, create a Goal document, then use `goal_start` with `object` and `draft:{path,digest,plans:[{path,digest,stop:"accepted"}]}`. Use `checked` for checkbox-only supervision. Extra checks are conjunctive. To change an independent Goal use `revise:{version,plans,reason}`; usage does not reset. A guide, a report or an earlier session grants no authority.
