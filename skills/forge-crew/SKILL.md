---
name: forge-crew
description: Guide Pi Forge Crew work, including preparation, resumption and changes after feedback.
---

# Crew

Review this wave’s feedback before deciding the next wave. Check the current source, version, permissions and execution decision. A guide, report or earlier session cannot grant approval.

## Explain the decision

1. **Pass conditions.** State only what the original agreement requires, unchanged. End the list there. Would a different valid method still satisfy the agreement? If so, the method belongs below.
2. **Evidence and verdict.** Say what the feedback establishes. Distinguish a failed condition from one not yet verified. Explaining a failure does not turn it into a pass.
3. **Next wave (adjustable).** Say what you would keep, replace, reorder or drop and why. Choose methods and optional reviewers within scope. You can recheck evidence without waiting for permission to change the underlying records.
4. **Open questions.** Separate what remains unknown from what blocks delivery. You can report “cause unknown” and deliver the findings unless the agreement requires a diagnosis. Suggestions, investigation steps and preferred evidence formats do not create new requirements.

Ask only for decisions or authority actually missing. If a requested method is unavailable, explain the gap rather than silently substituting another. For planning-only requests, describe the revised sequence without executing it or implying a restart.

## Run examples

Use /crew new <request> or run_start with mode:"crew" (crew_begin without mode on legacy surfaces). Example first task: {"id":"survey","description":"Inspect existing tests","dependencies":[],"wave":1,"acceptance":["List uncovered scenarios with paths"]}. Supply object, objective and tasks. Group independent work, separate write claims, and honor any agreed review requirements. Compare actual evidence to criteria before retaining, replacing or dropping tentative later work. Record unresolved feedback and stopPoint; notes are not dispatch.

For a new adjustable run use /workflow prepare <object> <target> session <proposal-json> with kind:"direct", mode:"crew", adaptive:true, objective, seats, supervision and tasks. A fixed begin graph is not adjustable. For a running adaptive workflow update it in place, not by preparing another run. After survey is accepted and all children stop, add a regression task for the missing retry case in wave 2. Call run_update with mode:"crew", object and update:{generation,reason:"survey found untested retries",tasks:[task]}. Use the current generation and full task shape above with an originally authorized agent, claims and isolation. Keep dependencies valid. Use work_update with mode:"crew", object, generation and record for notes only.

Use run_update with mode:"crew", object and update:{generation,reason,tasks:[],control:{task,action,callId}} to correct, finish or cancel the exact attempt. Omit callId only to cancel queued work. Check delivery, actual stop and evidence independently; review late results against their original version. Do not resend on restart. Keep unrelated authorized work moving.

If only crew_begin is exposed, omit mode and pass object plus update for adjustments, or object, generation, record and recordOnly:true for notes. Do not send a new graph to update a run.
