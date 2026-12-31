import { approvalDigest } from "../src/forge/plan-policy.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";
import { scopedRequirements } from "../src/forge/workflows/work-context.js";
import { projectWorkflowWidget } from "../src/forge/workflows/workflow-widget.js";
import { expect, it } from "vitest";
import { fixture, launchFixture, proposal } from "./workflow-admission-fixture.js";
import { reviseArrangement, type ArrangementUpdate } from "../src/forge/workflows/arrangement.js";
import { selectModeReady } from "../src/forge/workflows/swarm-scheduler.js";
import type { WorkflowState } from "../src/forge/workflows/workflow-types.js";

const job = { ...proposal().tasks[0]!, checks: [{ kind: "contains" as const, file: "result", text: "verified" }] };
function initial(mode: "crew" | "swarm"): WorkflowState {
  const task = { ...job, wave: mode === "crew" ? 1 : undefined };
  return { session: "session-a", object: "work", mode, paused: false, stopped: false, consumed: [], generation: 0,
    proposalKind: "direct", roleDigests: { [job.id]: "role" }, wave: mode === "crew" ? { [job.id]: 1 } : undefined,
    arrangement: { original: proposal({ mode, adaptive: true, tasks: [task] }), roles: { [job.id]: "role" }, history: [], graphDigest: "" },
    swarm: { version: 1, owner: "session-a", runId: "run-session-a", state: "active", objective: "work", seats: 2, revision: 0,
      ownedChildren: [], tasks: [{ ...task, attempts: [], state: "ready" }] } };
}
function revise(s: WorkflowState, tasks: ArrangementUpdate["tasks"], control?: ArrangementUpdate["control"]) {
  return reviseArrangement(s, { tasks, control, reason: "change", generation: s.generation }, () => "role");
}
const cancel = { task: job.id, action: "cancel" as const };
it("preserves frozen criteria and checks while allowing refinement and stronger checks", () => {
  const s = initial("swarm");
  for (const changed of [{ checks: undefined }, { acceptance: ["less"] }, { checks: [{ ...job.checks[0]!, text: "v" }] }])
    expect(() => revise(s, [{ ...job, ...changed }])).toThrow(/frozen/);
  const stronger = { ...job, description: "inspect again", acceptance: [...job.acceptance, "more"], checks: [...job.checks, { ...job.checks[0]!, text: "more" }] };
  const next = revise(s, [stronger]);
  expect(next.swarm!.tasks[0]).toMatchObject(stronger);
  expect(() => revise(next, [job])).toThrow(/frozen/);
  const removed = reviseArrangement(revise(s, [{ ...job, id: "other" }]),
    { generation: 0, reason: "split", remove: [job.id], tasks: [] }, () => "role");
  expect(() => revise(removed, [{ ...job, checks: undefined }])).toThrow(/frozen/);
  const withdrawn = reviseArrangement(revise(next, [{ ...job, id: "other" }]),
    { generation: 0, reason: "split", remove: [job.id], tasks: [] }, () => "role");
  const restored = JSON.parse(JSON.stringify(withdrawn));
  expect(() => revise(restored, [job])).toThrow(/frozen/);
  expect(revise(restored, [stronger]).swarm!.tasks.at(-1)).toMatchObject(stronger);
  expect(s.arrangement!.history).toEqual([]);
});
it.each(["crew", "swarm"] as const)("%s withdraws without accepting or satisfying dependencies", mode => {
  const withdrawn = revise(initial(mode), [], cancel);
  const next = revise(withdrawn, [{ ...job, id: "docs" }, { ...job, id: "blocked", dependencies: [job.id] }]);
  expect(selectModeReady({ mode, swarm: next.swarm!, wave: next.wave }).map(t => t.id)).toEqual(["docs"]);
  next.swarm!.tasks[1]!.state = "accepted";
  const { workflows } = fixture();
  workflows.bind(next);
  const close = () => workflows.closeExecution(next.session, next.object, mode);
  expect(close).toThrow(/unfinished/);
  const done = revise(next, [], { ...cancel, task: "blocked" });
  const widget = projectWorkflowWidget([done], done.session, 0, "en").lines.join(" ");
  expect(widget).toContain("2 withdrawn");
  expect(widget).toContain("wave 1/1");
  expect(widget).not.toContain("failed");
  workflows.replace(done, done.generation);
  expect(close().swarm).toMatchObject({ state: "closed", tasks: [{ state: "failed", intervention: { delivery: "withdrawn" } }, { state: "accepted" }, { state: "failed" }] });
});
it("keeps in-flight cancellation outstanding until the matching attempt stops", () => {
  const s = initial("crew"), t = s.swarm!.tasks[0]!;
  t.state = "running"; t.attempts.push({ number: 1, callId: "call", status: "running" });
  const held = revise(s, [], { ...cancel, callId: "call" }), old = held.swarm!.tasks[0]!;
  old.state = "failed"; old.attempts[0]!.status = "reported";
  const advance = () => revise(held, [{ ...job, id: "next" }]);
  expect(advance).toThrow(/Settle/);
  old.intervention!.stopped = true;
  expect(advance().swarm!.tasks[0]).toEqual(old);
  old.intervention!.action = "correct";
  expect(advance).toThrow(/Settle/);
});

it("keeps the original mapped entry pending when later Crew work changes IDs", () => {
  const s = initial("crew");
  const later = { ...job, id: "later", wave: 2 };
  s.arrangement!.original.tasks.push(later);
  const source = { ...s, object: "A", revision: 3, mode: "solo" as const, swarm: undefined, arrangement: undefined,
    plan: renderPlan({ goal: "source", tasks: ["mapped work", "unrelated"], context: "note", approach: "review", risks: "r", requirements: ["retain originals"], acceptance: ["verify output"] }, "now") };
  s.mappedPlans = [{ kind: "plan", objectId: "A", revision: 3, digest: approvalDigest(source), links: [{ task: "later", entry: 1 }] }];
  s.arrangement!.original.plans = structuredClone(s.mappedPlans);
  s.swarm!.tasks[0]!.state = "accepted";
  const next = revise(s, [{ ...later, id: "replacement" }]);
  expect(next.mappedPlans).toEqual(s.mappedPlans);
  expect(next.settlementGaps).toEqual(["A/1: pending later"]);
  expect(scopedRequirements(next, {} as never)).toContain("Mapped Plan A v3: later");
  expect(scopedRequirements(next, {} as never)).toContain("unassigned");
  expect(scopedRequirements(next, {} as never, "replacement")).not.toContain("Mapped Plan A");
  const brief = scopedRequirements(next, {} as never, undefined, () => source);
  expect(brief).toContain("retain originals");
  expect(brief).toContain("mapped work");
  expect(brief).not.toContain("unrelated");
  const changed = scopedRequirements(next, {} as never, undefined, () => ({ ...source, revision: 4 }));
  expect(changed).toContain("scope changed");
  expect(changed).not.toContain("mapped work");
  next.swarm!.tasks[1]!.state = "accepted";
  const { workflows } = fixture();
  workflows.bind(next);
  expect(workflows.settleMapped(next.session, next.object)).toEqual(["A/1: pending later"]);
});

it("leaves a withdrawn Swarm mapping pending; stale unissued work does not retain a claim", () => {
  const f = fixture(), state = initial("swarm");
  launchFixture(f);
  const task = state.swarm!.tasks[0]!;
  task.claims = [{ path: "out", mode: "write" }];
  state.swarm!.tasks.push({ ...task, id: "independent" });
  state.mappedPlans = [{ kind: "plan", objectId: "missing", revision: 1, digest: "a".repeat(64), links: [{ task: job.id, entry: 1 }] }];
  state.arrangement!.original.plans = state.mappedPlans;
  f.workflows.bind(state);
  expect(f.workflows.dispatch(state.session, state.object).map(t => t.id)).toEqual(["independent"]);
  const next = reviseArrangement(state, { generation: 0, tasks: [{ ...job, id: "replacement" }], reason: "replace", remove: [job.id] }, () => "role");
  expect(next.settlementGaps).toEqual([`missing/1: pending ${job.id}`]);
  expect(next.swarm!.tasks.at(-1)?.attempts).toEqual([]);
});
