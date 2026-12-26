import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import { progressiveDisclosureCapability, WORKFLOW_TOOL_GROUPS } from "../src/forge/context-loading/index.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import type { CompositeChild } from "../src/forge/workflows/composite-admission.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import type { WorkflowLaunchServiceContract } from "../src/forge/workflows/workflow-launch-types.js";
import { projectWorkflowWidget } from "../src/forge/workflows/workflow-widget.js";

it("declares workflow tools directly and never restores an excluded member during fallback", () => {
  const tools = new Map<string, unknown>();
  const starts: Array<() => void> = [];
  const excluded = new Set<string>();
  const pi = {
    on(event: string, handler: () => void) { if (event === "session_start") starts.push(handler); },
    registerCommand() {},
    registerTool(tool: { name: string; parameters: unknown }) { tools.set(tool.name, tool.parameters); },
    getAllTools: () => ["Agent", ...tools.keys()].map(name => ({ name, sourceInfo: { path: "fixture/forge" } })),
    getActiveTools: () => [...tools.keys()].filter(name => !excluded.has(name)),
  };
  const api = pi as unknown as ExtensionAPI;
  const workflows = registerWorkflows(api);
  const before = starts.length;
  const handle = registerWorkflowCommands(api, workflows);
  expect(progressiveDisclosureCapability(false, api)).toEqual({ selected: false, effective: false });
  for (const name of Object.values(WORKFLOW_TOOL_GROUPS).flat()) expect(tools.get(name)).toBeDefined();
  starts.slice(before).forEach(start => start());
  expect(progressiveDisclosureCapability(true, api)).toEqual({ selected: false, effective: false });
  expect(handle.prepareGroups(["crew", "swarm"], "internal")).toEqual({
    already: ["crew", "swarm"], added: [], unavailable: [], changed: false,
  });
  excluded.add("swarm_begin");
  expect(handle.prepareGroups(["swarm"], "model")).toEqual({
    already: [], added: [], changed: false,
    unavailable: [{ group: "swarm", reason: "unsupported", missing: ["swarm_begin"] }],
  });
  expect(pi.getActiveTools()).not.toContain("swarm_begin");
});

const stages = [
  { objectId: "scan", taskId: "read-a", mode: "crew" },
  { objectId: "review", taskId: "read-b", mode: "swarm" },
] as const;
const session = "fixture", objectId = "parent", runId = "run";

function prepare(initialTaskIds: string[] = [stages[0].taskId]) {
  let enabled = true;
  const project = mkdtempSync(path.join(tmpdir(), "forge-dynamic-contract-"));
  const ledger = new ForgeLedger(path.join(project, "ledger.sqlite"));
  onTestFinished(() => { ledger.close(); rmSync(project, { recursive: true, force: true }); });
  ledger.createRun({ runId, project, parentSession: session });
  const generation = ledger.acquireControl(runId, "owner");
  const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI);
  workflows.attach(ledger, runId, generation, session);
  const digest = "a".repeat(64);
  const service: WorkflowLaunchServiceContract = new WorkflowLaunchService({
    workflows, ledger, currentSession: () => session, runId: () => runId, canDispatch: () => enabled,
    ownerGeneration: () => generation, projectForSession: () => project,
    verifyBasis: () => ({ valid: true, approved: true, digest }),
    roleDigest: () => "fixture-reader", isRoleAvailable: () => true, isTrustedContext: () => true,
    createContext: () => ({ cwd: project }) as ExtensionContext,
  });
  const running: CompositeChild[] = [];
  service.registerCompositeAdapter("probe", {
    stages, initialTaskIds,
    run(child) {
      running.push(child);
      return new Promise<void>(resolve => child.signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  });
  const draft = service.prepare({ session, objectId, targetId: "target",
    basis: { kind: "session", sessionId: session, messageId: "msg", summaryDigest: digest },
    proposal: { kind: "composite", adapterId: "probe", mode: "swarm", objective: "inspect", supervision: "none",
      seats: 2, maxTurns: 3, maxMinutes: 1, tasks: stages.map(({ taskId }) => ({ id: taskId, description: "inspect",
        dependencies: [], claims: [], acceptance: ["report"], agent: "reader" })) },
  });
  if (draft.status !== "prepared") throw new Error(draft.missing.join());
  const { ref, rootId } = draft.prepared;
  const event = { sessionId: session, objectId, source: "interactive" as const, createdAt: Date.now() };
  return {
    setDispatch(value: boolean) { enabled = value; },
    running, rootId, snapshot: () => workflows.snapshot(session), attempts: () => ledger.attemptsForRun(runId),
    decide: (action: "start" | "defer") => service.decide(ref, action, { ...event, action, eventId: "first", preparedRef: ref }),
    admit: (epoch: number) => service.admit(rootId, stages[1].objectId, stages[1].taskId, "attempt-b", epoch),
    inspect: () => service.inspect(session, objectId),
    cancel() {
      const preparedRef = service.controlRef(session, objectId)!;
      return service.control(preparedRef, "cancel", { ...event, preparedRef, eventId: "stop", action: "cancel" });
    },
  };
}

it("stageGateProbe blocks the initial batch when dispatch is disabled after preparation", () => {
  const f = prepare();
  f.setDispatch(false);
  expect(f.decide("start").status).toBe("blocked");
  expect(f.attempts()).toEqual([]);
  expect(f.running).toEqual([]);
});

it("stageGateProbe rechecks dispatch before later admission without consuming the attempt", () => {
  const f = prepare([]);
  expect(f.decide("start").status).toBe("started");
  const epoch = f.inspect().ownerEpoch!;
  const before = f.snapshot();
  f.setDispatch(false);
  expect(f.admit(epoch).status).toBe("blocked");
  expect(f.attempts()).toEqual([]);
  expect(f.running).toEqual([]);
  expect(f.snapshot()).toEqual(before);
  f.setDispatch(true);
  expect(f.admit(epoch)).toEqual({ status: "admitted", attemptId: "attempt-b" });
  expect(f.running).toMatchObject([stages[1]]);
  expect(f.cancel().status).toBe("applied");
});

it("does not grant admission on preparation or deferral", () => {
  const f = prepare();
  expect(f.admit(1).status).toBe("blocked");
  expect(f.decide("defer").status).toBe("deferred");
  expect(f.admit(1).status).toBe("blocked");
  expect(f.running).toEqual([]);
  expect(f.attempts()).toEqual([]);
});

it("admits the second stage once under the committed root and projects without writing", () => {
  const f = prepare();
  expect(f.decide("start").status).toBe("started");
  expect(f.running).toMatchObject([stages[0]]);
  const { ownerEpoch, decisionId } = f.running[0]!;
  expect(f.admit(ownerEpoch + 1).status).toBe("blocked");
  expect(f.attempts()).toHaveLength(1);
  expect(f.admit(ownerEpoch)).toEqual({ status: "admitted", attemptId: "attempt-b" });
  expect(f.admit(ownerEpoch).status).toBe("blocked");
  expect(f.running).toMatchObject(stages.map(stage => ({ ...stage, ownerEpoch, decisionId, rootId: f.rootId })));
  expect(f.attempts()).toHaveLength(2);
  const states = f.snapshot(), original = structuredClone(states);
  expect(states).toMatchObject([{ consumed: [decisionId] }]);
  expect(f.inspect()).toMatchObject({ kind: "composite", rootId: f.rootId, ownerEpoch, progress: { total: 2 } });
  expect(projectWorkflowWidget(states, session, Date.now(), "en").lines.join(" ")).toContain("Swarm");
  expect(projectWorkflowWidget(states, "other", Date.now(), "en").lines).toEqual([]);
  expect(states).toEqual(original);
  expect(f.snapshot()).toEqual(original);
  expect(f.cancel().status).toBe("applied");
  expect(f.running.every(child => child.signal.aborted)).toBe(true);
  expect(f.inspect().dispatch).toBe("stopped");
  expect(projectWorkflowWidget(f.snapshot(), session, Date.now(), "en").lines).toEqual([]);
});
