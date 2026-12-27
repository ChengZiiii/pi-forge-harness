import { expect, it, vi } from "vitest";
import { fixture, launchFixture, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";
import { prepareDynamic, readCandidate, digestText, type DynamicHost } from "../src/forge/workflows/dynamic/entry.js";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";
import type { WorkflowBasis } from "../src/forge/workflows/launch-control.js";
vi.mock("../src/current-trust.js", () => ({ currentTrust: () => true }));

const program = JSON.stringify({ v: 1, limits: { parallel: 1, steps: 2, attempts: 2, seconds: 60 },
  body: [{ id: "scan", op: "stage", group: "inspect", mode: "solo", args: {} }], final: ["verify"] });
const bindings = JSON.stringify({ roles: ["fixture-reader"], modules: {}, inputs: {}, questions: {}, artifacts: {},
  groups: { inspect: { mode: "solo", inputs: {}, result: "job", tasks: { job: { role: "fixture-reader", description: "inspect",
    acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [], output: "bool" } } } },
  checks: { verify: { entry: "scripts/check.mjs", args: [], cwd: ".", timeout: 10, artifacts: [] } } });
const draft = { objectId: "review", targetId: "target", objective: "review", source: { kind: "session" }, program, bindings };
function setup(approved = true, source: WorkflowBasis["kind"] = "session") {
  const f = fixture(), service = launchFixture(f, { sourceApproved: () => approved });
  const run = vi.fn(async () => {});
  const host: DynamicHost = { isWorker: () => false, candidate: () => program, adapter: (_, proposal) => ({
    stages: [{ objectId: "child", taskId: proposal.tasks[0]!.id, mode: "solo" }], initialTaskIds: [proposal.tasks[0]!.id], run,
  }) };
  f.workflows.configureDynamic(host);
  const { input, ...preview } = readCandidate(JSON.stringify(draft), f.session);
  const project = f.directory, digest = "a".repeat(64);
  let basis: WorkflowBasis = sessionBasis(f.session);
  if (source === "file") basis = { kind: source, project, path: "input.md", digest };
  if (source === "openspec") basis = { kind: source, project, changeId: "change", revision: "1", digest };
  if (source === "plan") {
    const plan = renderPlan({ goal: "review", context: "local", approach: "read", tasks: ["inspect"], risks: "none", acceptance: ["report"] }, "2026-01-01");
    f.workflows.bind({ session: f.session, object: "review", generation: 0, revision: 0, plan, mode: "solo", paused: false, stopped: false, consumed: [] });
    basis = { kind: source, objectId: "review", digest: f.workflows.decisionDigest(f.session, "review"), revision: f.workflows.getState(f.session, "review").revision! };
  }
  const result = prepareDynamic(service, { ...input, ...preview, session: f.session, basis }, host);
  if (result.status !== "prepared") throw new Error(result.missing.join());
  return { ...f, service, host, run, prepared: result.prepared };
}
it.each(["session", "file", "openspec", "plan"] as const)("prepares %s without creating a Plan or dispatching", source => {
  const f = setup(false, source);
  expect(f.prepared.basis.kind).toBe(source);
  expect(f.workflows.snapshot(f.session).filter(s => s.plan)).toHaveLength(source === "plan" ? 1 : 0);
  expect(f.service.decide(f.prepared.ref, "start", trustedEvent(f.prepared)).status).toBe("blocked");
  expect(f.run).not.toHaveBeenCalled();
});
it.each(["planning", "expired", "forged", "defer", "attach_goal", "resume_goal"])("does not dispatch on %s", reason => {
  const f = setup();
  if (reason === "planning") f.workflows.setMode(f.session, "plan");
  const choice = reason === "defer" || reason === "attach_goal" || reason === "resume_goal" ? reason : "start";
  const event = trustedEvent(f.prepared, Date.now() - (reason === "expired" ? 301000 : 0), { action: choice });
  if (reason === "forged") event.source = "model" as never;
  expect(f.service.decide(f.prepared.ref, choice, event).status).toBe(reason === "defer" ? "deferred" : "blocked");
  expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(0);
});
it("consumes the same trusted root decision once", () => {
  const f = setup(), event = trustedEvent(f.prepared);
  const first = f.service.decide(f.prepared.ref, "start", event);
  expect(first.status).toBe("started");
  expect(f.service.decide(f.prepared.ref, "start", event)).toEqual(first);
  expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
});
it("adopts exact raw text by reference, not a model confirmation", () => {
  const f = setup(), candidate = { agentId: "custom", version: 1, digest: digestText(program) };
  const raw = JSON.stringify({ ...draft, program: undefined, candidate });
  expect(readCandidate(raw, f.session, f.host).programDigest).toBe(candidate.digest);
  expect(() => readCandidate(raw, f.session, { ...f.host, candidate: () => program + " " })).toThrow(/digest/);
  expect(() => readCandidate(JSON.stringify({ ...draft, confirmed: true }), f.session)).toThrow(/confirmed/);
});
it("saves without starting and rejects recursive intent", async () => {
  const f = setup(), commands = new Map<string, any>(), notices: string[] = [];
  registerWorkflowCommands({ on() {}, registerCommand(name: string, command: any) { commands.set(name, command); }, registerTool() {} } as never, f.workflows);
  const ctx = { cwd: f.directory, sessionManager: { getSessionId: () => f.session }, ui: { notify: (text: string) => notices.push(text) } };
  await commands.get("dynamic").handler(`template save sample ${JSON.stringify(draft)}`, ctx);
  expect(JSON.parse(notices[0]!)).toMatchObject({ dispatched: false });
  f.host.isWorker = () => true;
  await commands.get("dynamic").handler(`start ${f.prepared.ref}`, ctx);
  expect(notices.at(-1)).toMatch(/main session/);
  expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(0);
});

it("does not infer a cancellation target; only cancels the selected root", async () => {
  const f = setup();
  const first = f.service.decide(f.prepared.ref, "start", trustedEvent(f.prepared));
  expect(first.status).toBe("started");
  const { input, ...preview } = readCandidate(JSON.stringify({ ...draft, objectId: "second", targetId: "other" }), f.session);
  const other = prepareDynamic(f.service, { ...input, ...preview, session: f.session, basis: sessionBasis(f.session) }, f.host);
  if (other.status !== "prepared") throw new Error(other.missing.join());
  expect(f.service.decide(other.prepared.ref, "start", trustedEvent(other.prepared, Date.now(), { eventId: "second" })).status).toBe("started");
  const commands = new Map<string, any>(), confirm = vi.fn(async () => true), notices: string[] = [];
  registerWorkflowCommands({ on() {}, registerCommand(name: string, command: any) { commands.set(name, command); }, registerTool() {} } as never, f.workflows);
  const ctx = { cwd: f.directory, hasUI: true, mode: "rpc", sessionManager: { getSessionId: () => f.session }, ui: { confirm, notify: (value: string) => notices.push(value) } };
  await commands.get("dynamic").handler("cancel", ctx);
  expect(JSON.parse(notices[0]!).candidates).toHaveLength(2);
  expect(confirm).not.toHaveBeenCalled();
  await commands.get("dynamic").handler(`cancel ${other.prepared.rootId}`, ctx);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(f.workflows.getState(f.session, "review").stopped).toBe(false);
  expect(f.workflows.getState(f.session, "second").stopped).toBe(true);
});
