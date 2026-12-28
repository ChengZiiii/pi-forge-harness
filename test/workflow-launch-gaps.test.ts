import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { bindWorkflowSourceSnapshot, directSourcePrompt } from "../src/forge/workflows/basis-adapter.js";
import { renderPlan, tickTask } from "../src/forge/workflows/plan-file.js";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";

vi.mock("../src/current-trust.js", () => ({ currentTrust: () => true }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it("keeps Plan progress distinct from edits to the prepared agreement", () => {
  const f = fixture();
  const plan = renderPlan({ goal: "Verify", context: "local", approach: "read", tasks: ["inspect file"], risks: "none", acceptance: ["report"] }, "2026-01-01");
  f.workflows.bind({ session: f.session, object: "review", generation: 0, revision: 0, plan, mode: "solo", paused: false, stopped: false, consumed: [] });
  const digest = () => f.workflows.decisionDigest(f.session, "review");
  const original = digest();
  const progress = tickTask(plan, 1, "2026-01-02");
  const state = f.workflows.getState(f.session, "review");
  const saved = f.workflows.replace({ ...state, plan: progress }, state.generation);
  expect(digest()).toBe(original);
  f.workflows.replace({ ...saved, plan: progress.replace("inspect file", "edit file") }, saved.generation);
  expect(digest()).not.toBe(original);
  expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
});

function harness() {
  const f = fixture();
  vi.stubEnv("PI_CODING_AGENT_DIR", f.directory);
  const settings = path.join(f.directory, "forgeharness.json");
  const enable = (workflowAutoStart: boolean) => writeFileSync(settings, JSON.stringify({ workflowAutoStart }));
  const message = { id: "user-1", type: "message", message: { role: "user", content: [{ type: "text", text: "Read  only" }] } };
  const branch = [message];
  const ctx = { cwd: f.directory, hasUI: true, mode: "rpc", sessionManager: {
    getSessionId: () => f.session, getBranch: () => branch, buildContextEntries: () => [],
  }, ui: { confirm: vi.fn(async () => true), notify: vi.fn((_text: string, _level: string) => {}) } };
  const service = new WorkflowLaunchService({
    workflows: f.workflows, ledger: f.ledger, runId: () => f.runId, ownerGeneration: () => f.ownerGeneration,
    currentSession: () => f.session, projectForSession: () => f.directory, isTrustedContext: () => true,
    isRoleAvailable: () => true, roleDigest: role => `fixture:${role}`, createContext: () => ctx as never,
    // An optimistic adapter cannot replace the independent branch check.
    verifyBasis: () => ({ valid: true, approved: false, digest: createHash("sha256").update("Read  only").digest("hex") }),
    getAdmissionContext: () => ({ manager: {} as never, reconciler: { admitAuthorized: request => {
      const { nextState: state, allowedTaskIds, ...binding } = request;
      const next = structuredClone(state), task = next.swarm!.tasks[0]!;
      next.generation++;
      task.state = "reserved";
      task.attempts.push({ number: 1, callId: "attempt", status: "reserved", agent: task.agent });
      f.ledger.admit(f.runId, f.ownerGeneration, { ...binding, taskId: JSON.stringify([request.objectId, task.id]),
        workflowTaskId: task.id, taskDefinition: "fixture", attemptId: "attempt", attempt: 1, role: "fixture-reader",
        roleDigest: "fixture:fixture-reader", expectedWorkflowState: JSON.stringify(state), nextWorkflowState: JSON.stringify(next),
        claims: [], definitionDigest: "fixture", requestId: "attempt" });
      return { admitted: 1, blocked: [] };
    } } }),
  });
  f.workflows.configureLaunch(service);
  let handle!: (args: string, context: typeof ctx) => Promise<void>;
  registerWorkflowCommands({ on() {}, registerTool() {}, registerCommand(name: string, command: { handler: typeof handle }) {
    if (name === "workflow") handle = command.handler;
  } } as never, f.workflows);
  const call = async (args: string) => {
    ctx.ui.notify.mockClear();
    await handle(args, ctx);
    return ctx.ui.notify.mock.calls.at(-1)![0];
  };
  const prepare = async (object = "work") => {
    const result = JSON.parse(await call(`prepare ${object} target session ${JSON.stringify(proposal({ objective: "Read  only" }))}`));
    expect(result.prepared.proposal.objective).toBe("Read  only");
    return result.prepared.ref as string;
  };
  return { ...f, service, call, prepare, enable, branch, ctx };
}

it("binds outside the compacted window but rejects removal from the active branch", async () => {
  const h = harness(), ref = await h.prepare();
  await h.call(`approve-source ${ref}`);
  h.branch.length = 0;
  expect(await h.call(`start ${ref}`)).toContain('"stale"');
  expect(await h.call(`prepare other target session ${JSON.stringify(proposal())}`)).toMatch(/no readable/i);
  expect(h.ledger.attemptsForRun(h.runId)).toEqual([]);
});

it("edited text and withdrawn session receipts cannot authorize launch or resume", async () => {
  const h = harness(), ref = await h.prepare();
  await h.call(`approve-source ${ref}`);
  h.branch[0]!.message.content[0]!.text = "edited";
  expect(await h.call(`start ${ref}`)).toContain('"stale"');
  expect(h.ledger.attemptsForRun(h.runId)).toEqual([]);
  expect(() => h.service.checkSourceForResume({ session: h.session, basisKind: "session" } as any)).toThrow(/rebind/i);
});

it.each(["crew", "swarm"] as const)("warns on overlapping %s claims without calling admission", mode => {
  const f = fixture(), admission = vi.fn(), service = launchFixture(f, { admission });
  const tasks = ["one", "two"].map(id => ({ ...proposal().tasks[0]!, id, ...(mode === "crew" ? { wave: 1 } : {}), claims: [{ path: "shared.md", mode: "write" as const }] }));
  const input = { session: f.session, objectId: "work", targetId: "target", basis: sessionBasis(f.session), proposal: proposal({ mode, tasks, seats: 2 }) };
  const result = service.prepare(input);
  expect(result.status).toBe("prepared");
  expect(result.warnings.join(" ")).toContain("one and two have overlapping write claims");
  tasks[0]!.acceptance = [];
  expect(() => service.prepare(input)).toThrow(/invalid task/);
  expect(admission).not.toHaveBeenCalled();
  expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  expect(f.workflows.snapshot(f.session)).toEqual([]);
});

it("preserves OpenSpec progress only, rejecting changed acceptance and lost files", () => {
  const project = canonicalClaimPath(fixture().directory), dir = path.join(project, "openspec/changes/example");
  mkdirSync(path.join(dir, "specs/example"), { recursive: true });
  for (const file of ["proposal.md", "design.md", "specs/example/spec.md"]) writeFileSync(path.join(dir, file), "scope");
  const tasks = path.join(dir, "tasks.md");
  writeFileSync(tasks, "- [ ] 1.1 Read  only");
  const basis = bindWorkflowSourceSnapshot({ kind: "openspec", project, trustedProject: project, changeId: "example" });
  const prompt = () => directSourcePrompt(basis, project), original = prompt();
  writeFileSync(tasks, "- [x] 1.1 Read  only");
  expect(prompt()).toBe(original);
  writeFileSync(tasks, "- [x] 1.1 Read only");
  expect(prompt).toThrow(/changed/);
  renameSync(tasks, tasks + ".old");
  expect(prompt).toThrow(/changed/);
});

it.each(["disabled", "revoke", "expire", "rewrite", "different-ref", "no-ui", "cancel"])("does not dispatch after %s", async scenario => {
  const h = harness(), ref = await h.prepare();
  if (scenario !== "disabled") h.enable(true);
  await h.call(`approve-source ${ref}`);
  if (scenario === "no-ui") h.ctx.hasUI = false;
  if (scenario === "cancel") h.ctx.ui.confirm.mockResolvedValue(false);
  const response = await h.call(`preconfirm ${ref}`);
  if (scenario === "disabled") expect(response).toMatch(/opt-in/);
  else if (scenario === "no-ui") expect(response).toMatch(/unavailable/);
  else if (scenario === "cancel") expect(response).toMatch(/cancelled/);
  else expect(response).toMatch(/Preconfirmed/);
  if (scenario === "revoke") await h.call(`revoke ${ref}`);
  if (scenario === "rewrite") {
    h.enable(false);
    renameSync(path.join(h.directory, "forgeharness.json"), path.join(h.directory, "disabled.json"));
    h.enable(true);
  }
  if (scenario === "expire") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_000);
  h.ctx.ui.confirm.mockResolvedValue(false);
  const result = await h.call(`start ${scenario === "different-ref" ? await h.prepare("other") : ref}`);
  expect(result).toMatch(scenario === "expire" ? /expired/ : scenario === "rewrite" ? /revoked/ : scenario === "no-ui" ? /unavailable/ : /cancelled/);
  expect(h.ledger.attemptsForRun(h.runId)).toEqual([]);
});

it("consumes a delayed decision once, shares the receipt only for that ref, and rejects a competing start", async () => {
  const h = harness(), ref = await h.prepare(), other = await h.prepare("other");
  h.enable(true);
  expect(await h.call(`preconfirm ${ref}`)).toMatch(/approval/);
  await h.call(`approve-source ${ref}`);
  await h.call(`approve-source ${other}`);
  expect(await h.call(`preconfirm ${ref}`)).toMatch(/Preconfirmed/);
  const decide = vi.spyOn(h.service, "decide");
  let release!: (value: boolean) => void;
  h.ctx.ui.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
  const competing = h.call(`start ${other}`);
  h.ctx.ui.confirm.mockClear();
  const first = JSON.parse(await h.call(`start ${ref}`));
  expect(first.status).toBe("started");
  expect(h.ctx.ui.confirm).not.toHaveBeenCalled();
  const event = decide.mock.calls[0]![2];
  expect(h.service.decide(ref, "start", event)).toEqual(first);
  expect(h.service.decide(other, "start", { ...event, objectId: "other", preparedRef: other })).toMatchObject({ status: "blocked", missing: [expect.stringContaining("consumed")] });
  release(true);
  await competing;
  expect(JSON.parse(h.ctx.ui.notify.mock.calls.at(-1)![0])).toMatchObject({ status: "blocked", missing: [expect.stringMatching(/already active/)] });
  const competitor = decide.mock.calls.at(-1)![2];
  expect(h.ledger.getDecision(`launch-${competitor.eventId}`)).toBeUndefined();
  h.ctx.ui.confirm.mockResolvedValue(false);
  expect(await h.call(`start ${ref}`)).toMatch(/cancelled/);
  expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(1);
  expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(1);
  h.branch.length = 0;
  expect(() => h.service.checkSourceForResume(h.workflows.getState(h.session, "work"))).toThrow(/rebind/i);
});

it.each(["attach_goal", "resume_goal"] as const)("rejects %s without frozen checks or an original Goal", async action => {
  const h = harness(), ref = await h.prepare();
  await h.call(`approve-source ${ref}`);
  const event = trustedEvent(h.service.getPrepared(ref)!, Date.now(), { action });
  expect(h.service.decide(ref, action, event)).toMatchObject({ status: "blocked",
    missing: [action === "attach_goal" ? "frozen Goal checks required" : "original Goal unavailable"] });
  expect(h.ledger.getDecision(`launch-${event.eventId}`)).toBeUndefined();
  expect(h.ledger.attemptsForRun(h.runId)).toEqual([]);
});

it("revokes an unanswered confirmation before a delayed RPC answer arrives", async () => {
  const h = harness(), ref = await h.prepare();
  h.enable(true);
  await h.call(`approve-source ${ref}`);
  let answer!: (value: boolean) => void;
  h.ctx.ui.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
  const waiting = h.call(`preconfirm ${ref}`);
  await h.call(`revoke ${ref}`);
  answer(true);
  expect(await waiting).toMatch(/revoked/);
  h.ctx.ui.confirm.mockResolvedValue(false);
  expect(await h.call(`start ${ref}`)).toMatch(/cancelled/);
  expect(h.ledger.attemptsForRun(h.runId)).toEqual([]);
});

it.each(["approve-source", "preconfirm", "start"])("rejects planning ABA during %s", async action => {
  const h = harness(), ref = await h.prepare();
  h.enable(true);
  if (action !== "approve-source") {
    await h.call(`approve-source ${ref}`);
    expect(() => h.service.requireApprovedSource(ref)).not.toThrow();
  }
  const epoch = h.workflows.getMode(h.session).epoch;
  h.ctx.ui.confirm.mockImplementationOnce(async () => {
    h.workflows.setMode(h.session, "plan");
    h.workflows.setMode(h.session, "normal");
    return true;
  });
  const answer = await h.call(`${action} ${ref}`);
  expect(h.workflows.getMode(h.session)).toMatchObject({ mode: "normal", epoch: epoch + 2 });
  expect(answer).toMatch(/changed|blocked|stale|revoked|expired/i);
  expect(() => h.service.requireApprovedSource(ref)).toThrow(/changed/);
  expect(h.ledger.attemptsForRun(h.runId)).toEqual([]);
  expect(h.workflows.snapshot(h.session)).toEqual([]);
});
