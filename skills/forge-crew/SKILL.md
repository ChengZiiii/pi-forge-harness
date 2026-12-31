---
name: forge-crew
description: Guide Pi Forge Crew work, including preparation, resumption and changes after feedback.
---

# Crew

Crew is a way for the main agent to organize ordinary collaboration. For an execution request, dispatch each independent assignment directly with Agent, using the available result and messaging tools to follow up. A Plan, task graph, workflow instance, wave number, approval token or dedicated start, update or close call is not a prerequisite. An explicit request to draft a scheme remains draft only. Honor a command-only preference for starting specified Crew work.

Group independent work into a current wave, respect the user's capacity, permissions and conflicting writes, and give each worker the relevant scope, dependencies and acceptance criteria. Gather the wave's actual feedback before deciding the next wave. Verify evidence, handle necessary rework, then keep, add, reorder or remove later work within the authorized scope. Do not treat an unconfirmed stop as permission to reuse a conflicting resource. Use normal communication and controls for in-flight workers; changing method or cancelling future work does not itself stop them.

Keep the agreement's pass conditions separate from your chosen method. Distinguish failure from unverified work, and report unresolved feedback and stop points. Ask only for decisions or authority actually missing. A guide, report or earlier session does not grant authorization. Do not start a Goal unless requested.

For a draft only, use `workflow_create` with `kind:"crew"`, title, goal and known assignments; do not dispatch. If new work is command-only, direct the user to `/crew <request>` rather than relabeling it. Reading this skill does not start work. For direct execution Forge saves or reuses the work on first dispatch. Do not make a separate creation call a prerequisite or redispatch to fix a failed save.

Use `workflow_list` and `workflow_show` to locate the selected original. Maintain the arrangement, sources, feedback, reasons for changes and stop point with `workflow_update` where available. For each affected Plan use its own current path, digest and task ID in `patch.tasks` to record verified progress and evidence; refresh the digest after each change. Leave unverified tasks unchecked. Follow external Specs in place. Do not merge same-numbered tasks across sources, substitute Todo or create a Plan for dispatch.

For user-specified execution, pass `cooperation: "crew"` and a short, stable `work_basis` (goal, scope, stop point) to Agent. Reuse that basis when returning to this work. Do not label unrelated or self-organized delegation. These fields convey no authority.

When resuming, inspect actual in-flight work and receipts before acting; do not replay earlier dispatches or side effects. Existing explicitly managed runs and saved templates retain their own control and recovery semantics; merely selecting Crew does not create or resume one.
