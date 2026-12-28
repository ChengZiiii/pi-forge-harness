import { renderWorkflowPanel } from "../src/forge/workflows/commands.js";
import { expect, it } from "vitest";
import { join } from "node:path";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { readInspections } from "../src/forge/workflows/inspector.js";
import { fixture } from "./workflow-admission-fixture.js";
import type { SwarmTask } from "../src/forge/workflows/swarm-scheduler.js";

it("persists overlap, reservation delay, late receipt, rework and incomplete spans across reopen", () => {
  let now = 1000;
  const f = fixture({ now: () => now });
  const { ledger, runId, ownerGeneration: generation, session, directory } = f;
  const tasks: SwarmTask[] = [];
  function reserve(id: string, dispatchId: string) {
    let task = tasks.find(t => t.id === id);
    const taskId = JSON.stringify(["o", id]);
    if (!task) {
      task = { id, description: id, dependencies: [], claims: [], acceptance: [], attempts: [], state: "reported" };
      tasks.push(task); ledger.defineTask(runId, generation, taskId, "fixture");
    }
    const attempt = task.attempts.length + 1;
    task.attempts.push({ number: attempt, callId: dispatchId, status: "reported" });
    ledger.reserve({ runId, generation, taskId, attempt, dispatchId, requestId: dispatchId }, []);
    ledger.bind(dispatchId, generation, dispatchId);
  }
  ledger.queueRequest(runId, generation, { requestId: "b", digest: "b", taskId: JSON.stringify(["o", "B"]) });
  now = 1005;
  reserve("A", "a"); reserve("B", "b");
  now = 1010; ledger.start("a", generation);
  now = 1020; ledger.start("b", generation);
  now = 1040; ledger.confirmStopped("a");
  now = 1050; ledger.recordResult("b", generation, "b", "b", "ok"); ledger.confirmStopped("b");
  now = 1090; ledger.recordResult("a", generation, "a", "a", "late"); ledger.confirmStopped("a");
  reserve("A", "retry"); ledger.start("retry", generation);
  now = 1100; ledger.confirmStopped("retry");
  reserve("C", "lost"); ledger.start("lost", generation);
  reserve("D", "waiting");
  f.workflows.bind({ session, object: "o", generation: 0, consumed: [], mode: "swarm", paused: false, stopped: false,
    swarm: { version: 1, owner: session, objective: "fixture", runId, revision: 1, seats: 4, state: "active", ownedChildren: [], tasks } });
  ledger.releaseControl(runId, "fixture-owner", generation);
  now = 990000;
  const reopened = new ForgeLedger(join(directory, "ledger.sqlite"), { now: () => now });
  try {
    const next = reopened.acquireControl(runId, "restarted");
    const workflows = registerWorkflows({ on() {} } as never);
    workflows.attach(reopened, runId, next, session);
    const state = workflows.getState(session, "o");
    const stops = workflows.stopReceipts(state);
    expect(stops).toEqual({ retry: true, b: true, lost: false, waiting: false });
    expect(workflows.stopReceipts({ ...state, object: "other" })).toEqual({});
    expect(workflows.stopReceipts({ ...state, session: "other" })).toEqual({});
    expect(renderWorkflowPanel({ ...state, stopReceipts: stops })).toContain("reported, stopped, not accepted");
    expect(renderWorkflowPanel({ ...state, stopReceipts: stops })).toContain("reported, stop unknown, not accepted");
    reopened.confirmStopped("lost", "manual clearance", runId, next);
    const nodes = readInspections(session, [state], [], reopened, runId, next, directory).find(v => v.title.includes(runId))!.nodes;
    const lines = nodes.map(n => n.detail.filter(d => d.startsWith("#")));
    expect(lines[0]).toHaveLength(2);
    expect(lines[0]![0]).toMatch(/5ms.*1010.*1040.*30ms.*0ms ×1.*10ms ×2/);
    expect(lines[0]![1]).toMatch(/1090.*1100.*10ms.*0ms ×1/);
    expect(lines[1]![0]).toMatch(/5ms.*15ms.*1020.*1050.*30ms.*0ms ×2.*20ms ×1/);
    expect(lines[2]![0]).toMatch(/1100.*(unverified|待核实)/);
    expect(lines[3]![0]).toMatch(/unknown.*(unverified|待核实)/);
    expect(JSON.stringify(lines)).not.toContain("990000");
  } finally { reopened.close(); }
});
