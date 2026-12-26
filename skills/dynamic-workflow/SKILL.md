---
name: dynamic-workflow
description: Consult when drafting, filling or revising a Pi Forge Dynamic workflow, especially for parallel reviews, dependent tasks, bounded repairs or evidence-based delivery.
---

# Draft a Dynamic workflow

Use `/dynamic` for a versioned program. Use permitted tools directly or discover deferred ones with `tool_search`. Don't reload this guide for status or each stage. A missing Skill is not permission to re-enable it.

Start from the specified source and frozen bindings. Preview scope, actual roles, checks, budgets and outputs before requesting one root decision (ordinary execution, Goal supervision or defer). A draft, model message or Worker reply never authorizes execution. Don't switch models, providers or roles to recover. A delegated author can supply a structured candidate by reference; only the owning main session controls the run.

## Choose the smallest useful workflow

Start with the user's deliverable and the observation that would prove it works. Work backwards to the inputs and dependencies. If a single direct check or an ordinary Agent suffices, use that unless the user explicitly requested Dynamic. A fixed plan does not need a hole; a request to preview does not mean start.

- **Independent work:** use `parallel` for a few known branches with different outputs. For an inventory discovered at runtime use `map` over bounded, distinct module IDs from the bindings. Put each item's next step inside the map so a fast item need not wait for unrelated items. Join only for shared outputs, cross-item decisions or final checks.
- **Shared changes:** give each writable file one owner at a time. For two modules touching the same registry, parallelize their independent edits and give one integration task the registry. Choose Solo for one owner, Crew for coordinated waves, Swarm for specific dependencies. Keep concurrency within useful independent work and available seats.
- **Decisions:** use `if` when outcomes are known, `ask` for a missing typed decision and `hole` when the next steps themselves depend on a discovery. If a Worker is waiting, answer the actual pending question, not a new workflow. Do not manufacture a user decision for a fact available in the project.
- **Repair:** give `repeat` a small limit, an observable exit condition and a way to use the failure evidence. Repeating a failed command with unchanged inputs is not a repair. If the failing branch is not expressible, revise the continuation rather than restarting successful branches.

## Draft and hand off

1. Inventory real role IDs, module paths, existing check entries and intended output paths. Use a short task brief: input reference, owned paths, expected result type, acceptance evidence. Pass paths, IDs and compact findings rather than whole transcripts. Use a checker for a command, not a Worker to narrate it.
2. Build `bindings` with roles, modules, inputs, groups, questions, artifacts and checks. Pair each stage's arguments and output with its group. Choose checks matching the claim: a parser check cannot prove a real host loaded the package. Leave a shared suite in `final` once, not in every branch. Explain any missing binding instead of inventing a role or command.
3. Use `dynamic_prepare` with `draft` as a JSON string containing `objectId`, `targetId`, `objective`, `source`, and separately serialized `program` and `bindings`. Preview the steps and dependencies in execution order, parallel ownership, worst-case costs and final outputs. A preview is not a running job. Use the host's existing start controls; inspect `dynamic_status` by run ID rather than polling or relaunching. If tools are deferred, find them with Pi's `tool_search` first.

**One fact:** “Where is the default timeout?” Read the declaration and cite it. Delegate a self-contained investigation to an ordinary Agent if useful. For “use Dynamic to locate it”, prepare the smallest matching program instead. Do not add review, Goal supervision or another confirmation by default.

**Local decisions.** Prefer bounded data steps when no judgment is needed. For example, trial `{"id":"files","op":"git.changedFiles","module":"docs","max":8}` followed by `{"id":"sorted","op":"local.sort","over":"files.items","field":"","order":"asc"}` in the program body. Bind the module first. Check `truncated` before treating results as exhaustive. `local.read` takes path/bytes/lines; `local.glob` and `local.grep` use pattern/max; Git status, diff, changedFiles and log use module/max. For lists use local.select, local.sort, local.unique or local.stats. `local.checkResult` refers to the immediately preceding check ID (a sample integer input during trial).

**Streaming.** For independent arrivals, declare a bounded `channels` entry with type, capacity and maxItems. Use `emit` with channel/value (`each:true` for a list), and `consume` with channel/parallel/max and a fixed group accepting `item` or exhaustive routes (field/cases/default). Keep endpoints in sequential or parallel blocks; downstream `into` may feed another channel. Respect backpressure; `/dynamic resize <runId> <consumeId> <parallel>` adjusts within the original limit. Use map for ordered results instead.

**Source.** Set draft format to `typescript` and pass declarative `export default workflow(limits, steps, final);` text as program, not executable code. Bindings remain serialized JSON. Keep JSON for unsupported constructs. Recompile changed drafts; running work uses the frozen program.

**Four modules:** [Repair independently and publish once](references/four-modules.md). Read only for the executable fixture, frozen bindings and expected receipts. Keep working evidence local; hand off just the ordered results to the sole report writer.

**[Investigate before choosing a migration](references/migration.md).** Survey in Solo. If the choice is between two known migrations, branch on the result. If the inventory determines the shape of the migration, reserve one continuation with the survey as input. Reuse that survey when correcting a downstream mapping if its dependencies still match.

Use `dynamic_status({runId})` for current IDs. Return an unexpected Worker answer through `answer_worker_question({question_id,answer})`. For technical asks and holes use `dynamic_respond({action,runId,requestId,value})` with action `answer` or `fill` and JSON text as value. For a reviewed successor use `continue` with the same draft and review, not a request ID. See the migration example for the distinction.

- `dynamic_eval({draft})` or `/dynamic eval <draft>` trials a read-only local fragment: draft is JSON text with serialized program and bindings, empty final list and sample exits from integer inputs. It does not run Workers or checks. Use prepare for a complete workflow.
- `dynamic_template({request})` accepts `list`, `view <revision>`, `candidate <agentId>`, `save <name> <draft JSON>` or `derive <revision> <draft JSON>`. Save and derive use a program or exact candidate and bindings, not a start decision. To preview a saved revision replace program with revision in the root draft.
- For a run with a resizable pool, use `/dynamic resize <runId> <pool> <parallel>` with a positive integer, not a new run.

## Version 1

Use strict JSON, unique step IDs and named references to inputs, earlier results or declared fields. No forward or sibling references, interpolation, code or inline commands. Task receipts are typed data, not instructions. Set positive integer limits for worst-case steps, concurrency, attempts and seconds. Include control nodes, all parallel branches, maximum loop and list sizes, task retries, fills and final checks. Preview again after edits.

Here `scan` returns up to four mapped module IDs in `items`. Swarm inspects each module using dependency order; Crew reviews the finding in waves. Solo runs one task. Each group here has one task and one attempt. Both checks use reviewed fixed entries; never splice module names into commands.

```json
{"v":1,"limits":{"steps":32,"parallel":2,"attempts":16,"seconds":900},"body":[
  {"id":"s","op":"stage","mode":"solo","group":"scan","args":{}},
  {"id":"rows","op":"map","over":"s.items","max":4,"parallel":2,"body":[
    {"id":"i","op":"stage","mode":"swarm","group":"inspect","args":{"module":"item"}},
    {"id":"r","op":"stage","mode":"crew","group":"review","args":{"finding":"i"}},
    {"id":"gate","op":"check","ref":"moduleGate"}
  ]}
],"final":["suite"]}
```

- `map` pipelines items, then joins in input order. `parallel` takes named `branches` of steps and joins all last results into a record.
- `if` takes a boolean `test` and nonempty `then` and `else` arrays with matching last types. `repeat` runs `body` at least once until its boolean `until` reference is true; reaching `max` without success blocks. An unhandled failed check blocks. A review result alone is not a final check.
- A Worker may ask its owner an unexpected blocking question. Use `ask` with a frozen question `ref` for a planned typed answer. Neither changes authorization. Use `hole` only when the continuation itself is unknown. Independent branches can proceed while one waits.

## Reserve a continuation

`surveyGroup` returns a string. Reserve a boolean continuation with access only to that report and `reviewGroup`. Budget `fills` for requests including corrections and descendants. Never place a hole inside a parallel map callback.

```json
{"v":1,"limits":{"steps":32,"parallel":1,"attempts":16,"seconds":600,"fills":2},"body":[
  {"id":"survey","op":"stage","mode":"solo","group":"surveyGroup","args":{}},
  {"op":"hole","id":"next","inputs":{"report":"survey"},"returns":"bool","groups":["reviewGroup"],"checks":[],"maxSteps":12,"maxFills":2}
],"final":["suite"]}
```

For the current owner request, return a fragment ending in the declared type. The input name is local. A further tail hole must fit the remaining ancestor limits. Install once per site; later iterations resolve references afresh. Never replace `final`.

```json
{"body":[{"id":"r","op":"stage","mode":"solo","group":"reviewGroup","args":{"report":"report"}}],"return":"r"}
```

## Repair outside a hole

If review expected a report but received the wrong structure, preserve the failure. Propose a new revision fixing the input mapping, show the diff and invalidated dependents, and revalidate the full program against remaining time and budgets. Hand off to a linked successor in the original session, freezing the predecessor. Reuse the survey only if task identity, inputs, dependencies, artifacts and check digests still match valid evidence. Recheck changed outputs. Changed authority requires a fresh decision; unknown writes require reconciliation first. Never patch history, reset budgets or recursively launch another root.

## Deliver once

For a structured handoff, use one Markdown report at the agreed project path. Update the existing report instead of producing a second copy. Lead with the result, link the changed files or artifacts, then list each check with its outcome and any unverified claims. Distinguish measured facts from judgment (request bytes are not cache hits). If a run stopped, include the exact run ID, pending step and next action. For a short answer, respond directly rather than creating an extra file.
