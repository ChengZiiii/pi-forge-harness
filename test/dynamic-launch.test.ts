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

import { ForgeLedger as FreshLedger, canonicalClaimPath } from "../src/forge/ledger.js";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bindTemplate, type Template } from "../src/forge/workflows/dynamic/store.js";
it("discovers portable scoped revisions without the original ledger and never imports runtime answers", () => {
  const f = setup(), { workflows, session, directory, ledger } = f;
  ledger.createRun({ runId: "owned", project: canonicalClaimPath(directory), parentSession: session });
  workflows.attach(ledger, "owned", ledger.acquireControl("owned", "a"), session);
  f.handlers.get("session_start")!({}, { cwd: directory, sessionManager: { getSessionId: () => session } });
  const b = JSON.parse(bindings);
  b.inputs = { flag: { type: "bool", value: true }, name: { type: "string", value: "private-answer" } };
  b.checks.verify.entry = "verify.mjs";
  const check = join(directory, "verify.mjs");
  writeFileSync(check, "// v1");
  const { preview } = readCandidate(JSON.stringify({ ...draft, bindings: JSON.stringify(b) }), session);
  const store = workflows.dynamicStore(session);
  expect(store.templates()).toEqual([]);
  const saved = store.save("scan", preview, undefined, undefined, { purpose: "inspect", defaults: { flag: false } });
  const call = (args: string) => workflows.projectFileAction(session, args);
  call(`personal ${saved.revision}`);
  const path = join(directory, saved.files[0].path);
  const text = readFileSync(path, "utf8");
  expect(text).not.toContain("private-answer");
  const file = JSON.parse(text);
  file.notes.purpose = "new examples";
  writeFileSync(path, JSON.stringify(file));
  const other = fixture({ session: "new" });
  const db = new FreshLedger(join(other.directory, "fresh.sqlite"));
  try {
    db.createRun({ runId: "fresh", project: canonicalClaimPath(directory), parentSession: "new" });
    other.workflows.attach(db, "fresh", db.acquireControl("fresh", "b"), "new");
    other.handlers.get("session_start")!({}, { cwd: directory, sessionManager: { getSessionId: () => "new" } });
    expect(other.workflows.dynamicStore("new").templates()).toEqual([]);
    const pick = 'template {"name":"scan"}';
    expect(() => call(pick)).toThrow(/ambiguous/);
    const selected = other.workflows.projectFileAction("new", pick) as Template;
    expect(selected.program).toEqual(preview.program);
    expect(other.workflows.projectFileAction("new", "templates")).toMatchObject([{ purpose: "new examples" }]);
    delete b.inputs;
    const bind = (name: unknown) => bindTemplate(directory, selected, JSON.stringify(b), { name });
    expect(() => bind(42)).toThrow(/name.*string/);
    expect(bind("fresh").bindings.inputs).toMatchObject({ flag: { value: false }, name: { value: "fresh" } });
    expect(() => bindTemplate(directory, selected, "{}")).toThrow(/name.*modules.*checks/);
    writeFileSync(check, "// v2");
    expect(() => bind("other")).toThrow(/verify.*drift/);
    expect(ledger.attemptsForRun(f.runId)).toEqual([]);
  } finally { db.close(); }
});

it("checks Dynamic template creation at model save/derive, not reads, revisions or direct commands", async ({ onTestFinished }) => {
  const f = setup();
  vi.stubEnv("PI_CODING_AGENT_DIR", f.directory);
  onTestFinished(() => vi.unstubAllEnvs());
  const project = canonicalClaimPath(f.directory);
  f.ledger.createRun({ runId: "owned", project, parentSession: f.session });
  f.workflows.attach(f.ledger, "owned", f.ledger.acquireControl("owned", "a"), f.session);
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  const notify = vi.fn(), confirm = vi.fn();
  const ctx = { cwd: f.directory, sessionManager: { getSessionId: () => f.session }, ui: { notify, confirm } };
  f.handlers.get("session_start")!({}, ctx);
  registerWorkflowCommands({ on() {}, registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: any) { commands.set(name, command); } } as never, f.workflows);
  const model = async (request: string) => {
    const result = await tools.get("dynamic_template").execute("id", { request }, undefined, undefined, ctx);
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0].text);
  };
  const direct = async (request: string) => {
    await commands.get("dynamic").handler(`template ${request}`, ctx);
    return JSON.parse(notify.mock.lastCall![0]);
  };
  const raw = JSON.stringify(draft);
  const saved = await model(`save allowed ${raw}`);
  const revision = saved.result.revision;
  expect(saved.files).toHaveLength(3);
  expect((await model(`derive ${revision} ${raw}`)).files).toHaveLength(3);
  writeFileSync(join(f.directory, "forgeharness.json"), JSON.stringify({ allowDynamicFromChat: false }));
  const before = f.ledger.listProjectWorkflowFiles(project);
  const changed = JSON.stringify({ ...draft, program: program.replace('"seconds":60', '"seconds":70') });
  const save = `save restricted ${raw}`, derive = `derive ${revision} ${changed}`;
  await expect(model(save)).rejects.toThrow(/\/dynamic/);
  await expect(model(derive)).rejects.toThrow(/\/dynamic/);
  const revise = vi.fn((_sid: string, predecessor: string) => {
    if (predecessor !== f.prepared.rootId) throw Error("unknown predecessor");
    return { predecessor };
  });
  f.host.revise = revise;
  const revisionRequest = (predecessor: string) => tools.get("dynamic_prepare").execute("id", {
    predecessor, draft: JSON.stringify({ program, bindings }),
  }, undefined, undefined, ctx);
  await revisionRequest(f.prepared.rootId);
  await expect(revisionRequest("forged")).rejects.toThrow(/unknown predecessor/);
  expect(revise).toHaveBeenCalledTimes(2);
  expect(await model(`view ${revision}`)).toMatchObject({ name: "allowed" });
  expect(await model("list")).toHaveLength(2);
  expect(f.ledger.listProjectWorkflowFiles(project)).toEqual(before);
  expect(f.workflows.dynamicStore(f.session).templates()).toHaveLength(2);
  for (const request of [save, derive]) {
    const response = await direct(request);
    expect(response.files).toHaveLength(3);
    expect(response.files.every((file: any) => !file.error)).toBe(true);
  }
  await expect(model(`save next ${raw}`)).rejects.toThrow(/\/dynamic/);
  expect(f.ledger.listProjectWorkflowFiles(project)).toHaveLength(before.length + 4);
  expect(f.ledger.attemptsForRun("owned")).toEqual([]);
  expect(confirm).not.toHaveBeenCalled();
});
