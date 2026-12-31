import { expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { ForgeLedger, canonicalClaimPath } from "../src/forge/ledger.js";
import { clearSessionPermissionState, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { fixture as dynamicFixture } from "./dynamic-store-fixture.js";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";

function fixture(onTestFinished: (cleanup: () => void) => void, defaultTools?: string[]) {
  const root = mkdtempSync(join(tmpdir(), "forge-document-tools-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  const tools = new Map<string, any>();
  const start: Function[] = [];
  const pi = {
    on(event: string, listener: Function) { if (event === "session_start") start.push(listener); },
    registerCommand() {}, registerTool(tool: any) { tools.set(tool.name, tool); },
    getSettings: () => ({ defaultTools }),
    getActiveTools: () => defaultTools ?? [...tools.keys()],
    getAllTools: () => [...tools.values(), { name: "Agent" }].map(t => ({ ...t, sourceInfo: { path: "forge", source: "local" } })),
  } as unknown as ExtensionAPI;
  const ctx = { cwd: root, hasUI: true, ui: { confirm: async () => true }, isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "a", getBranch: () => [] } } as unknown as ExtensionContext;
  const workflows = registerWorkflows(pi);
  registerWorkflowCommands(pi, workflows);
  let ledger: ForgeLedger | undefined;
  onTestFinished(() => { ledger?.close(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const attach = () => {
    for (const fn of start) fn({}, ctx);
    ledger = new ForgeLedger(join(root, "ledger.db"));
    ledger.createRun({ runId: "r", project: canonicalClaimPath(root), parentSession: "a" });
    workflows.attach(ledger, "r", ledger.acquireControl("r", "owner"), "a");
  };
  const execute = async (name: string, input: object) => {
    const tool = tools.get(name);
    const args = validateToolArguments(tool, { id: "id", type: "toolCall", name, arguments: input });
    return tool.execute("id", args, undefined, undefined, ctx);
  };
  const call = async (name: string, input: object) => JSON.parse((await execute(name, input)).content[0].text);
  return { root, ctx, call, execute, workflows, attach };
}

it("edits and archives one ordinary Plan with only document tools and no execution owner", async ({ onTestFinished }) => {
  const { call, workflows, root } = fixture(onTestFinished, ["workflow_create", "workflow_list", "workflow_show", "workflow_update", "workflow_validate", "workflow_archive"]);
  const input = { kind: "plan", title: "同名", goal: "目标", tasks: [{ text: "first\nline", id: "a" }] };
  const { path, digest } = await call("workflow_create", input);
  await call("workflow_create", input);
  const before = readFileSync(join(root, path));
  expect(await call("workflow_list", { kind: "plan" })).toMatchObject({ total: 2 });
  expect(await call("workflow_show", { path })).toMatchObject({ item: { notes: { marks: [{ id: "a", text: "first\nline" }] } } });
  expect(await call("workflow_validate", { path })).toMatchObject({ valid: true });
  expect(readFileSync(join(root, path))).toEqual(before);
  await expect(call("workflow_archive", { path, digest })).rejects.toThrow(/not closed/);
  const marked = await call("workflow_update", { path, digest, patch: { tasks: [{ id: "a", done: true, evidence: ["proof"] }] } });
  await expect(call("workflow_update", { path, digest, patch: { stopPoint: "old" } })).rejects.toThrow(/changed/);
  const closed = await call("workflow_update", { path, digest: marked.digest, patch: { closed: true, results: ["verified"] } });
  expect(await call("workflow_archive", { path, digest: closed.digest })).toMatchObject({ status: "archived" });
  expect(await call("workflow_list", { status: "archived" })).toMatchObject({ total: 1 });
  expect(await call("workflow_list", {})).toMatchObject({ total: 1 });
  expect(workflows.snapshot("a")).toEqual([]);
});

it("honors chat preference at creation only, validates nested fields, and updates assignments", async ({ onTestFinished }) => {
  const { call, root, ctx } = fixture(onTestFinished);
  const input = { kind: "crew", title: "C", goal: "objective", tasks: [{ id: "a", text: "one", role: "Research", wave: 1 }] };
  await expect(call("workflow_create", { ...input, tasks: [{ text: "T", run: true }] })).rejects.toThrow(/tasks.0.run/);
  const { path, digest } = await call("workflow_create", input);
  writeFileSync(join(root, "forgeharness.json"), JSON.stringify({ allowCrewFromChat: false }));
  await expect(call("workflow_create", input)).rejects.toThrow(/\/crew/);
  await call("workflow_create", { ...input, kind: "swarm", tasks: [{ id: "a", text: "task" }, { text: "b", dependsOn: ["a"] }] });
  await call("workflow_update", { path, digest, patch: { tasks: [{ id: "a", wave: 2 }], feedback: ["adjust"], stopPoint: "here" } });
  expect(await call("workflow_show", { path })).toMatchObject({ item: { definition: { tasks: [{ id: "a", agent: "Research", wave: 2 }] }, notes: { stopPoint: "here" } } });
  ctx.isProjectTrusted = () => false;
  await expect(call("workflow_create", { ...input, kind: "swarm" })).rejects.toThrow(/trusted project/i);
});

it("allows read-only validation but rejects updates, damaged documents and stale writes", async ({ onTestFinished }) => {
  const { call, root } = fixture(onTestFinished);
  const { path, digest } = await call("workflow_create", { kind: "swarm", title: "S", goal: "audit", context: "find-needle" });
  setSessionPermissionOverride("a", "readOnly");
  try {
    expect(await call("workflow_list", { search: "find-needle" })).toMatchObject({ total: 1 });
    expect(await call("workflow_validate", { path })).toMatchObject({ valid: true });
    await expect(call("workflow_update", { path, digest, patch: { closed: true } })).rejects.toThrow(/readOnly/);
  } finally { clearSessionPermissionState("a"); }
  writeFileSync(join(root, path), "broken");
  await expect(call("workflow_validate", { path })).rejects.toThrow(/repair/);
  await expect(call("workflow_update", { path, digest, patch: { closed: true } })).rejects.toThrow(/repair|reread/);
  expect(readFileSync(join(root, path), "utf8")).toBe("broken");
});

it("reports legacy ledger-only saves as tool errors, keeping both drafts", async ({ onTestFinished }) => {
  const { execute, attach, ctx, workflows } = fixture(onTestFinished);
  attach();
  ctx.isProjectTrusted = () => false;
  const plan = { goal: "g", context: "c", approach: "a", tasks: ["t"], risks: "r", acceptance: ["ok"] };
  for (const [name, input] of [["plan_write", { object: "p", plan }], ["goal_write", { object: "g", description: "g", maxTurns: 1 }]] as const) {
    const response = await execute(name, input);
    expect(response.isError).toBe(true);
    expect(response.details).toMatchObject({ error: expect.stringContaining("Original not saved"), files: [{ error: expect.stringContaining("Ledger saved") }] });
  }
  expect(workflows.snapshot("a")).toHaveLength(2);
});

it("binds a Goal draft for supervision only on explicit start, without creating another original", async ({ onTestFinished }) => {
  const { call, attach, workflows, ctx } = fixture(onTestFinished);
  const confirm = vi.spyOn(ctx.ui, "confirm");
  attach();
  const { path, digest } = await call("workflow_create", { kind: "goal", title: "goal", goal: "verify", maxTurns: 3, stopConditions: ["stop at 3"], acceptance: ["publish nothing"] });
  expect(workflows.snapshot("a")).toEqual([]);
  await call("goal_start", { object: "supervise", draft: { path, digest, checks: [{ kind: "contains", file: "result.txt", text: "ok" }] } });
  const goal = workflows.getState("a", "supervise").goal!;
  for (const text of ["stop at 3", "publish nothing", "not bound"]) {
    expect(confirm.mock.calls[0][1]).toContain(text);
    expect(goal.description).toContain(text);
  }
  expect(goal.checks).toEqual([{ kind: "contains", file: "result.txt", text: "ok" }]);
  expect(goal).toMatchObject({ authorization: expect.any(String), maxTurns: 3, sourceDocument: { path, digest } });
  expect(await call("workflow_list", { kind: "goal", status: "all" })).toMatchObject({ total: 1 });
});

it("pins Plan definitions at document writes, reports unresolved references and never silently rebinds", async ({ onTestFinished }) => {
  const { call } = fixture(onTestFinished);
  const plan = await call("workflow_create", { kind: "plan", title: "P", goal: "first" });
  const ref = { kind: "plan", id: plan.id };
  const crew = await call("workflow_create", { kind: "crew", title: "C", goal: "inspect", sources: [ref, { kind: "plan", id: "missing" }] });
  expect(crew.issues).toEqual([expect.stringContaining("missing")]);
  const view = () => call("workflow_show", { path: crew.path });
  const first = await view();
  expect(first.sources[0]).toMatchObject({ ...ref, revision: plan.revision, digest: expect.any(String) });
  const update = (digest: string, patch: object) => call("workflow_update", { path: crew.path, digest, patch });
  const snapshot = await call("workflow_show", { path: plan.path });
  const bound = await update(crew.digest, { sources: [{ ...ref, digest: snapshot.digest }] });
  expect(bound.issues).toBeUndefined();
  expect((await view()).sources).toEqual([first.sources[0]]);
  const changed = await call("workflow_update", { path: plan.path, digest: plan.digest, patch: { goal: "second" } });
  const stale = await update(bound.digest, { sources: [{ kind: "plan", id: "missing" }, first.sources[0]] });
  expect(stale.issues).toHaveLength(2);
  const note = await update(stale.digest, { stopPoint: "still here" });
  expect((await view()).issues).toContainEqual(expect.objectContaining({ error: expect.stringContaining("changed") }));
  await update(note.digest, { sources: [ref] });
  expect((await view()).sources[0]).toMatchObject({ revision: changed.revision });
  expect((await view()).issues).toEqual([]);
});

it("template save and derive write revision-linked program mirrors, not independent Dynamic roots", () => {
  const { store, ledger, project, preview } = dynamicFixture();
  ledger.attachFiles("run", () => canonicalClaimPath(project));
  const saved = store.save("reusable", preview);
  const derived = store.derive(saved.revision, preview);
  for (const [revision, files] of [[saved.revision, saved.files], [derived.candidate.revision, derived.files]] as const) {
    expect(files).toHaveLength(3);
    expect(files.every(file => !file.error)).toBe(true);
    expect(files.filter(file => file.id === `template:${revision}`).map(file => file.path)).toEqual([
      expect.stringMatching(/dynamic\/.+\/workflow\.json$/), expect.stringMatching(/dynamic\/.+\/workflow\.md$/),
    ]);
  }
  expect(store.list()).toEqual([]);
  expect(ledger.attemptsForRun("run")).toEqual([]);
});
