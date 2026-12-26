import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import type { CompositeChild, CompositeAdapter } from "../src/forge/workflows/composite-admission.js";

const stages: CompositeAdapter["stages"] = [
  { objectId: "left", taskId: "read-a", mode: "crew" },
  { objectId: "right", taskId: "read-b", mode: "swarm" },
];
function fixture(requested = stages, maxTurns = 3) {
  const project = mkdtempSync(path.join(tmpdir(), "forge-composite-"));
  const ledger = new ForgeLedger(path.join(project, "ledger.sqlite"));
  onTestFinished(() => { ledger.close(); rmSync(project, { recursive: true, force: true }); });
  const session = "fixture", runId = "run", objectId = "parent";
  ledger.createRun({ runId, project, parentSession: session });
  const generation = ledger.acquireControl(runId, "owner");
  const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI);
  workflows.attach(ledger, runId, generation, session);
  const service = new WorkflowLaunchService({ workflows, ledger, currentSession: () => session,
    runId: () => runId, ownerGeneration: () => generation, projectForSession: () => project,
    verifyBasis: () => ({ valid: true, approved: true, digest: "a".repeat(64) }),
    roleDigest: () => "fixture-reader", isRoleAvailable: () => true, isTrustedContext: () => true,
    createContext: () => ({ cwd: project }) as ExtensionContext });
  const running: CompositeChild[] = [], stopped: string[] = [];
  service.registerCompositeAdapter("fixture", { stages: requested, async run(child) {
    running.push(child);
    await new Promise<void>(resolve => child.signal.addEventListener("abort", () => resolve(), { once: true }));
    stopped.push(child.objectId);
  } });
  const draft = service.prepare({ session, objectId, targetId: "target",
    basis: { kind: "session", sessionId: session, messageId: "msg", summaryDigest: "a".repeat(64) },
    proposal: { kind: "composite", adapterId: "fixture", mode: "swarm", objective: "inspect", supervision: "none",
      seats: 2, maxTurns, maxMinutes: 1, tasks: stages.map(({ taskId }) => ({ id: taskId, description: "inspect",
        dependencies: [], claims: [], acceptance: ["report"], agent: "reader" })) } });
  if (draft.status !== "prepared") throw new Error(draft.missing.join());
  const { ref, rootId } = draft.prepared;
  const event = { sessionId: session, objectId, eventId: "first", source: "interactive" as const, preparedRef: ref, action: "start" as const, createdAt: Date.now() };
  return { running, stopped, rootId, start: () => service.decide(ref, "start", event),
    cancel: () => service.control(service.controlRef(session, objectId)!, "cancel", { ...event, action: "cancel", eventId: "stop", preparedRef: service.controlRef(session, objectId)! }),
    states: () => workflows.snapshot(session), attempts: () => ledger.attemptsForRun(runId) };
}

it("runs two different child schedulers with one committed decision, budget and cancellation", async () => {
  const f = fixture();
  const result = f.start();
  expect(result).toMatchObject({ status: "started", executionAuthorization: "launch-first" });
  expect(f.start()).toEqual(result);
  expect(f.states()).toMatchObject([{ consumed: ["launch-first"], proposalKind: "composite" }]);
  expect(f.attempts()).toHaveLength(2);
  expect(f.running).toMatchObject(stages.map(stage => ({ ...stage, rootId: f.rootId, decisionId: "launch-first", ownerEpoch: 1, supervision: "none" })));
  const [a, b] = f.running;
  expect(a.attemptId).not.toBe(b.attemptId);
  expect(a.signal).toBe(b.signal);
  expect(a.takeTurn()).toBe(true);
  expect(b.takeTurn()).toBe(false);
  expect(f.cancel().status).toBe("applied");
  await Promise.resolve();
  expect(f.stopped.sort()).toEqual(["left", "right"]);
  expect(a.signal.aborted).toBe(true);
});

it.each([
  ["duplicate owner", { ...stages[1], taskId: "read-a" }, 3],
  ["out of scope", { ...stages[1], taskId: "write-c" }, 3],
  ["child Goal", { ...stages[1], supervision: "goal" }, 3],
  ["over budget", stages[1], 1],
] as const)("rolls back the entire root on %s", (_, stage, turns) => {
  const f = fixture([stages[0], stage], turns);
  expect(f.start().status).toBe("blocked");
  expect(f.running).toEqual([]);
  expect(f.attempts()).toEqual([]);
  expect(f.states()).toEqual([]);
});
