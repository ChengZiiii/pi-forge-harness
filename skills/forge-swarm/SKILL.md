---
name: forge-swarm
description: Guide Pi Forge Swarm work, including preparation, resumption and changes after feedback.
---

# Swarm

Refill ready independent tasks without waiting for unrelated slow work.

Use /swarm new <request> or run_start with mode:"swarm" (swarm_begin without mode on legacy surfaces). Supply object, objective, seats and tasks, e.g. {"id":"review","description":"Review results","dependencies":["implementation"],"acceptance":["Cite tested outcomes"]} alongside the implementation task. Respect dependency acceptance, real capacity, user seat caps and conflicting claims. Keep in-flight attempts accounted for. Reassess the ready set after each report; record blocked decisions and request missing evidence.

For a new adjustable run use /workflow prepare <object> <target> session <proposal-json> with kind:"direct", mode:"swarm", adaptive:true, objective, seats, supervision and tasks. A fixed begin graph is not adjustable. For a running adaptive workflow update it in place, not by preparing another run. If survey exposes a retry gap, add a retry investigation or refine the unissued review under its existing ID without dropping its original checks while unrelated attempts continue. Call run_update with mode:"swarm", object and update:{generation,reason:"survey found untested retries",tasks:[task]}. Use the current generation and full task shape above with an originally authorized agent, claims and isolation. Keep dependencies valid. Use work_update with mode:"swarm", object, generation and record for notes only.

Use run_update with mode:"swarm", object and update:{generation,reason,tasks:[],control:{task,action,callId}} to correct, finish or cancel the exact attempt. Omit callId only to cancel queued work. Check delivery, actual stop and evidence independently; review late results against their original version. Do not resend on restart. Keep unrelated authorized work moving.

Keep agreed acceptance criteria separate from your proposed method. Within authorized scope, choose investigation methods and optional reviewers yourself. Do not ask the user to decide whether to require independent review or block progress on that answer. Ask only for genuinely missing authorization or decisions required by the agreement. You may choose independent review within scope, but it is not a condition for passing unless the user or governing agreement requires it. For example, if the requirement is that exported rows match the source, compare the rows and cite discrepancies. A second reader can help investigate; their sign-off is not required by that criterion.

If only swarm_begin is exposed, omit mode and pass object plus update for adjustments, or object, generation, record and recordOnly:true for notes. Do not send a new graph to update a run.

These are examples, not mandatory arrangements. Separate explicit user constraints from proposed strategy. Check the current source, version, permissions and execution decision. Never infer approval from this guide, a report or an earlier session. If the requested method is unavailable explain the gap rather than silently substituting another.
