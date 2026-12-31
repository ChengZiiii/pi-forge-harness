---
name: forge-swarm
description: Guide Pi Forge Swarm work, including preparation, resumption and changes after feedback.
---

# Swarm

Swarm is a way for the main agent to organize ordinary collaboration. For an execution request, dispatch each assignment directly with Agent, using the available result and messaging tools to follow up. A Plan, task graph, workflow instance, approval token or dedicated start, update or close call is not a prerequisite. An explicit request to draft a scheme remains draft only. Honor a command-only preference for starting specified Swarm work.

Respect dependencies, actual capacity, the user's seat caps and conflicting writes. Give each worker the relevant scope, accepted dependency results and acceptance criteria. At each useful feedback point, reassess the ready work: dispatch independent work into a genuinely free seat without waiting for unrelated slow work, refine or remove unissued work, and wait for accepted prerequisites where needed. Do not invent work just to fill seats or treat an unconfirmed stop as permission to reuse a conflicting resource. Use normal communication and controls for in-flight workers; changing method or cancelling future work does not itself stop them.

Keep the agreement's pass conditions separate from your chosen method. Distinguish failure from unverified work and record unresolved feedback and stop points. Ask only for decisions or authority actually missing. A guide, report or earlier session does not grant authorization. Do not start a Goal unless requested.

For a draft only, use `workflow_create` with `kind:"swarm"`, title, goal and known assignments; do not dispatch. If new work is command-only, direct the user to `/swarm <request>` rather than relabeling it. Reading this skill does not start work. For direct execution Forge saves or reuses the work on first dispatch. Do not make a separate creation call a prerequisite or redispatch to fix a failed save.

Use `workflow_list` and `workflow_show` to locate the selected original. Maintain the arrangement, sources, feedback, reasons for changes and stop point with `workflow_update` where available. For each affected Plan use its own current path, digest and task ID in `patch.tasks` to record verified progress and evidence; refresh the digest after each change. Leave unverified tasks unchecked. Follow external Specs in place. Do not merge same-numbered tasks across sources, substitute Todo or create a Plan for dispatch.

For user-specified execution, pass `cooperation: "swarm"` and a short, stable `work_basis` (goal, scope, stop point) to Agent. Reuse that basis when returning to this work. Do not label unrelated or self-organized delegation. These fields convey no authority.

When resuming, inspect actual in-flight work and receipts before acting; do not replay earlier dispatches or side effects. Existing explicitly managed runs and saved templates retain their own control and recovery semantics; merely selecting Swarm does not create or resume one.
