import { expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { clearSessionPermissionState, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DatabaseSync } from "node:sqlite";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { portableWorkflowState, saveProjectWorkflowFile } from "../src/forge/workflows/project-workflow-files.js";
import { renderPlan, tickTask, transitionStatus } from "../src/forge/workflows/plan-file.js";
import { ForgeLedger, canonicalClaimPath } from "../src/forge/ledger.js";
import { queryProject } from "../src/forge/workflows/project-work.js";

it("round trips multiline Plan fields through ownerless creation and checkbox updates", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-multiline-"));
  try {
    const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { isProjectTrusted: () => true });
    const ctx = { cwd: root, sessionManager: { getSessionId: () => "multi" } } as unknown as ExtensionContext;
    const input = { goal: "g", context: "c", approach: "a", tasks: ["先检查\n再修复", "<!-- multiline -->literal"], risks: "r", acceptance: ["通过\n不得改配置", "single acceptance", "<!-- multiline -->literal"], nonGoals: ["不修改\n外部配置"], requirements: ["改代码\n不要发布"], checkPurposes: ["核查\n无发布"] };
    workflows.createProjectPlan("multi", "p", renderPlan(input, "now"), ctx);
    const get = () => (workflows.projectOriginals("multi", { status: "all", detail: true }, false, ctx) as any).items[0];
    let row = get();
    expect(row.item.definition).toMatchObject({ tasks: input.tasks, acceptance: input.acceptance, nonGoals: input.nonGoals, requirements: input.requirements, checkPurposes: input.checkPurposes });
    workflows.projectFileAction("multi", `patch ${JSON.stringify({ path: row.path, digest: row.digest, task: "task-1", done: true, evidence: "proof" })}`, ctx);
    row = get();
    expect(row.item.definition).toMatchObject({ tasks: input.tasks, acceptance: input.acceptance, nonGoals: input.nonGoals, requirements: input.requirements, checkPurposes: input.checkPurposes });
    expect(row.item.notes.marks[0]).toMatchObject({ id: "task-1", text: input.tasks[0], done: true, evidence: ["proof"] });
    expect(row.item.notes.history ?? []).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("reads project originals without an execution owner and checks the calling session and trust", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-independent-"));
  try {
    const [item] = portableWorkflowState({ object: "p", plan: renderPlan({ goal: "g", context: "c", approach: "a", tasks: ["t"], risks: "r", acceptance: ["ok"] }, "now") });
    const saved = saveProjectWorkflowFile(root, item!, { get: () => undefined, put: () => {} });
    const before = readFileSync(join(root, saved.path));
    let trusted = true;
    const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { isProjectTrusted: () => trusted });
    const ctx = { cwd: root, sessionManager: { getSessionId: () => "a" } } as unknown as ExtensionContext;
    const created = workflows.createProjectPlan("a", "other", renderPlan({ goal: "other", context: "context", approach: "approach", tasks: ["second"], risks: "risk", acceptance: ["ok"] }, "now"), ctx);
    expect(created.path).toContain(".pi/forge/plans/");
    expect(readFileSync(join(root, created.path), "utf8")).toContain("second");
    const result = workflows.projectFileAction("a", 'query {"status":"all"}', ctx) as any;
    expect(result.items).toHaveLength(2);
    const faultyLedger = { projectViewRecords: () => [], listProjectDefinitions: () => ({ items: [] }), workflowFileIndex: () => ({ get: () => { throw Error("index unavailable"); } }) } as unknown as ForgeLedger;
    const partial = queryProject(root, faultyLedger, { status: "all" });
    expect(partial.items).toHaveLength(2);
    expect(partial.issues.some(issue => issue.error.includes("index unavailable"))).toBe(true);
    const row = result.items.find((entry: any) => entry.id === "p");
    expect((workflows.projectFileAction("a", `select ${JSON.stringify({ path: row.path, digest: row.digest })}`, ctx) as any).item.id).toBe("p");
    expect(readFileSync(join(root, saved.path))).toEqual(before);
    const patched = workflows.projectFileAction("a", `patch ${JSON.stringify({ path: row.path, digest: row.digest, task: "task-1", done: true, stopPoint: "later" })}`, ctx) as any;
    expect(patched.changed).toContain("task-1");
    expect(() => workflows.projectFileAction("a", `patch ${JSON.stringify({ path: row.path, digest: row.digest, stopPoint: "stale" })}`, ctx)).toThrow(/changed/);
    expect(() => workflows.projectFileAction("b", 'query {}', ctx)).toThrow(/session/);
    trusted = false;
    expect(() => workflows.projectFileAction("a", 'query {}', ctx)).toThrow(/trusted project/i);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("enforces trust and read-only access without a ledger, while normal access archives completed originals", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-independent-access-"));
  const session = "independent-access";
  try {
    let trusted = true;
    const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { isProjectTrusted: () => trusted });
    const ctx = { cwd: root, sessionManager: { getSessionId: () => session } } as unknown as ExtensionContext;
    const plan = renderPlan({ goal: "g", context: "c", approach: "a", tasks: ["t"], risks: "r", acceptance: ["ok"] }, "now");
    setSessionPermissionOverride(session, "readOnly");
    expect((workflows.projectFileAction(session, 'query {"status":"all"}', ctx) as any).items).toEqual([]);
    expect(() => workflows.createProjectPlan(session, "p", plan, ctx)).toThrow(/permission/i);
    expect(readdirSync(root)).toEqual([]);

    setSessionPermissionOverride(session, "standard");
    const created = workflows.createProjectPlan(session, "p", plan, ctx);
    const row = (workflows.projectFileAction(session, 'query {"status":"all"}', ctx) as any).items.find((item: any) => item.id === "p");
    const ref = { path: row.path, digest: row.digest };
    const before = readFileSync(join(root, created.path));
    setSessionPermissionOverride(session, "readOnly");
    expect((workflows.projectFileAction(session, `select ${JSON.stringify(ref)}`, ctx) as any).item.id).toBe("p");
    expect(() => workflows.createProjectPlan(session, "other", plan, ctx)).toThrow(/permission/i);
    expect(() => workflows.projectFileAction(session, `patch ${JSON.stringify({ ...ref, stopPoint: "no" })}`, ctx)).toThrow(/permission/i);
    expect(() => workflows.projectFileAction(session, `archive ${JSON.stringify([ref])}`, ctx)).toThrow(/permission/i);
    expect(readFileSync(join(root, created.path))).toEqual(before);
    expect((workflows.projectFileAction(session, 'query {"status":"all"}', ctx) as any).items).toHaveLength(1);
    trusted = false;
    expect(() => workflows.projectFileAction(session, 'query {}', ctx)).toThrow(/trusted project/i);
    expect(() => workflows.createProjectPlan(session, "other", plan, ctx)).toThrow(/trusted project/i);
    expect(() => workflows.projectFileAction(session, `patch ${JSON.stringify({ ...ref, stopPoint: "no" })}`, ctx)).toThrow(/trusted project/i);
    expect(() => workflows.projectFileAction(session, `archive ${JSON.stringify([ref])}`, ctx)).toThrow(/trusted project/i);
    expect(readFileSync(join(root, created.path))).toEqual(before);

    trusted = true;
    setSessionPermissionOverride(session, "standard");
    expect((workflows.projectFileAction(session, `patch ${JSON.stringify({ ...ref, stopPoint: "continue" })}`, ctx) as any).changed).toContain("stopPoint");
    const approved = transitionStatus(plan, "approved", "now");
    const closed = transitionStatus(tickTask(approved, 1, "now"), "done", "now");
    const completion = { digest: createHash("sha256").update(closed).digest("hex"), evidence: [{ criterion: "ok", pass: true, evidence: "proof" }], checks: [] };
    const [completed] = portableWorkflowState({ object: "complete", plan: closed, planCompletion: completion });
    const saved = saveProjectWorkflowFile(root, completed!, { get: () => undefined, put: () => {} });
    const completedRow = (workflows.projectFileAction(session, 'query {"status":"all"}', ctx) as any).items.find((item: any) => item.id === "complete");
    const archived = workflows.projectFileAction(session, `archive ${JSON.stringify([{ path: completedRow.path, digest: completedRow.digest }])}`, ctx) as any;
    expect(archived[0].status).toBe("archived");
    expect(readFileSync(join(root, saved.path), "utf8")).toContain("归档状态：已归档");
  } finally {
    clearSessionPermissionState(session);
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps the current context until a successful replacement or shutdown", () => {
  const root = mkdtempSync(join(tmpdir(), "forge-owner-"));
  try {
    const handlers = new Map<string, Function>();
    const workflows = registerWorkflows({ on: (name: string, fn: Function) => handlers.set(name, fn) } as unknown as ExtensionAPI, { isProjectTrusted: () => true });
    const ctx = (id: string) => ({ cwd: root, sessionManager: { getSessionId: () => id, getBranch: () => [] } }) as unknown as ExtensionContext;
    handlers.get("session_start")!({}, ctx("a"));
    handlers.get("session_before_switch")?.({}, ctx("a"));
    expect(workflows.projectOriginals("a", {}).items).toEqual([]);
    handlers.get("session_shutdown")!({}, ctx("a"));
    expect(() => workflows.projectOriginals("a", {})).toThrow(/session/);
    handlers.get("session_start")!({}, ctx("b"));
    expect(workflows.projectOriginals("b", {}).items).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("plan_show reads only the requested session object before looking for a project original", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-show-"));
  const file = join(root, "ledger.db");
  const ledger = new ForgeLedger(file);
  try {
    const tools = new Map<string, Function>();
    const pi = { on() {}, registerCommand() {},
      getActiveTools: () => [...tools.keys()],
      getAllTools: () => [...tools.keys()].map(name => ({ name, sourceInfo: { path: "/fixture/forge.js" } })),
      registerTool(tool: { name: string; execute: Function }) { tools.set(tool.name, tool.execute); } } as unknown as ExtensionAPI;
    const ctx = { cwd: root, sessionManager: { getSessionId: () => "a", getBranch: () => [] } } as unknown as ExtensionContext;
    const workflows = registerWorkflows(pi, { isProjectTrusted: () => true });
    registerWorkflowCommands(pi, workflows);
    const call = async (name: string, args: object) => JSON.parse((await tools.get(name)!("id", args, undefined, undefined, ctx)).content[0].text);
    workflows.createProjectPlan("a", "original", renderPlan({ goal: "g", context: "c", approach: "a", tasks: ["t"], risks: "r", acceptance: ["ok"] }, "now"), ctx);
    ledger.createRun({ runId: "r", project: canonicalClaimPath(root), parentSession: "a" });
    workflows.attach(ledger, "r", ledger.acquireControl("r", "owner"), "a");
    for (const object of ["bad", "good"]) workflows.bind({ session: "a", object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [] });
    expect((await call("plan_list", {})).map((s: { object: string }) => s.object)).toEqual(["bad", "good"]);
    expect((await call("plan_show", { object: "original" })).item.id).toBe("original");
    expect((await call("plan_show", { object: "good" })).object).toBe("good");
    await expect(call("plan_show", { object: "missing" })).rejects.toThrow(/Plan not found/);
    const db = new DatabaseSync(file);
    try { db.exec("UPDATE workflows SET state='{broken' WHERE object_id='bad'"); } finally { db.close(); }
    expect((await call("plan_show", { object: "original" })).item.id).toBe("original");
    expect((await call("plan_show", { object: "good" })).object).toBe("good");
    await expect(call("plan_show", { object: "missing" })).rejects.toThrow(/Plan not found/);
    await expect(call("plan_show", { object: "bad" })).rejects.toThrow(SyntaxError);
    await expect(call("plan_list", {})).rejects.toThrow(SyntaxError);
  } finally {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("isolates bad rows only in read-only projections", () => {
  const ledger = new ForgeLedger(":memory:");
  try {
    const project = canonicalClaimPath(tmpdir());
    ledger.createRun({ runId: "r", project, parentSession: "a" });
    const generation = ledger.acquireControl("r", "owner");
    const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { verifySnapshot: () => true });
    workflows.attach(ledger, "r", generation, "a");
    workflows.bind({ session: "a", object: "good", generation: 0, mode: "solo", paused: false, stopped: false, consumed: [] });
    const read = ledger.workflowSnapshot.bind(ledger);
    ledger.workflowSnapshot = (...args) => [...read(...args), "{broken"];
    expect(workflows.snapshotView("a").states.map(state => state.object)).toEqual(["good"]);
    expect(workflows.snapshotView("a").errors).toHaveLength(1);
    expect(() => workflows.snapshot("a")).toThrow();
  } finally { ledger.close(); }
});
