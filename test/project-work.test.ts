import { freezeScope, reviseScope } from "../src/forge/workflows/goal-scope.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { expect, test } from "vitest";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./workflow-admission-fixture.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { digestPlan, goalDigest } from "../src/forge/workflows/index.js";
import { renderPlan, tickTask, transitionStatus } from "../src/forge/workflows/plan-file.js";
import { decodeProjectFile, portableWorkflowState, saveProjectWorkflowFile } from "../src/forge/workflows/project-workflow-files.js";

const plan = { goal: "same", tasks: ["a", "a"], context: "note", approach: "review", risks: "r", acceptance: ["ok"] };
function harness() {
  const f = fixture();
  let trusted = true;
  function attach(session: string) {
    const w = registerWorkflows({ on(name: string, fn: any) { if (name === "session_start") f.handlers.set(name, fn); } } as any, { isProjectTrusted: () => trusted });
    f.ledger.createRun({ runId: session, project: canonicalClaimPath(f.directory), parentSession: session });
    w.attach(f.ledger, session, f.ledger.acquireControl(session, session), session);
    f.handlers.get("session_start")!({}, { cwd: f.directory, sessionManager: { getSessionId: () => session } });
    return { w, call: (action: string, data = {}): any => w.projectFileAction(session, `${action} ${JSON.stringify(data)}`) };
  }
  const index = f.ledger.workflowFileIndex(f.directory);
  const save = (id: string) => saveProjectWorkflowFile(f.directory, portableWorkflowState({ object: id, plan: renderPlan(plan, "now") })[0], index).path;
  return { ...f, ...attach(f.session), save, attach, revoke: () => trusted = false };
}
test("empty read, exact path, last page, index divergence, damage and revocation", () => {
  const h = harness(), before = readdirSync(h.directory);
  expect(h.call("query").total).toBe(0);
  expect(readdirSync(h.directory)).toEqual(before);
  const paths = Array.from({ length: 6 }, (_, i) => h.save(`p${i}`));
  const row = h.call("query", { search: "same", limit: 1, offset: 5 }).items[0];
  expect(paths).toContain(row.path);
  const file = join(h.directory, row.path), edited = readFileSync(file, "utf8").replace("note", "new note");
  writeFileSync(file, edited);
  const result = h.call("query", { path: row.path, detail: true });
  expect(result.items[0].item.definition.context).toBe("new note");
  expect(result.issues[0].error).toMatch(/Index/);
  expect(readFileSync(file, "utf8")).toBe(edited);
  writeFileSync(file, "broken");
  expect(h.call("query").issues[0].path).toBe(row.path);
  expect(h.w.snapshot(h.session)).toEqual([]);
  h.revoke(); expect(() => h.call("query")).toThrow(/trusted/);
});

test("A-B-A and new session select original without transferring state; scoped archive is idempotent", () => {
  const h = harness(), other = h.attach("B");
  const mode = h.w.getMode(h.session);
  const a = h.save("a"), b = h.save("b");
  const ref = (path: string) => h.call("query", { status: "all", path }).items[0];
  for (const path of [a, b, a]) expect(h.call("select", ref(path)).path).toBe(path);
  expect(h.call("query").selected.path).toBe(a);
  expect(h.w.focusedWork(h.session)?.path).toBe(a);
  h.w.settleFocus(h.session);
  expect(h.w.focusedWork(h.session, "unrelated data")).toBeUndefined();
  for (const prompt of ["Continue the selected a Plan at the remaining task, retain my requirements. Step 1", "Continue this a Plan and verify", "继续已选的a计划并保留要求", "Continue the selected plan", "继续已选计划", "继续当前的计划，保留要求", "继续执行这份计划。"])
    expect(h.w.focusedWork(h.session, prompt)?.path).toBe(a);
  for (const prompt of ["Review a.js", "check a.txt", "Review a letter", "检查 a 的读音", "Continue the selected plan b", "继续当前目标"])
    expect(h.w.focusedWork(h.session, prompt)).toBeUndefined();
  expect(h.w.focusedWork(h.session, "continue b")).toBeUndefined();
  expect(h.w.focusedWork(h.session, "continue a")?.path).toBe(a);
  expect(h.w.focusedWork(h.session, "继续执行已选的a计划，保留要求")?.path).toBe(a);
  expect(h.w.focusedWork(h.session, "Explain the letter a, not a project task")).toBeUndefined();
  expect(h.w.focusedWork("B", "continue a")).toBeUndefined();
  h.w.clearFocus(h.session);
  expect(h.w.focusedWork(h.session, "continue a")).toBeUndefined();
  expect(other.call("query").selected).toBeUndefined();
  expect(other.call("select", ref(a)).item.id).toBe("a");
  expect(h.w.getMode(h.session)).toEqual(mode);
  expect(h.w.snapshot(h.session)).toEqual([]);
  const approved = transitionStatus(renderPlan(plan, "now"), "approved", "now");
  const checked = tickTask(tickTask(approved, 1, "now"), 2, "now");
  const closed = transitionStatus(checked, "done", "now");
  const planCompletion = { digest: digestPlan(closed), evidence: [{ criterion: "ok", pass: true, evidence: "result.md" }], checks: [] };
  const refs = ["closed1", "closed2", "checked"].map(object => ref(saveProjectWorkflowFile(h.directory,
    portableWorkflowState({ object, plan: object === "checked" ? checked : closed, planCompletion })[0], h.ledger.workflowFileIndex(h.directory)).path));
  const results = other.call("archive", [...refs, ref(a)]);
  expect(results.map((r: any) => r.status)).toEqual(["archived", "archived", undefined, undefined]);
  const visible = readFileSync(join(h.directory, refs[0].path), "utf8");
  expect(visible).toContain("归档状态：已归档");
  expect(() => decodeProjectFile(visible.replace("停点：", "停点：changed"), "plan")).toThrow(/停点 conflict/);
  expect(() => decodeProjectFile(visible.replace("已归档", "未归档"), "plan")).toThrow(/归档状态 conflict/);
  expect(other.call("archive", refs)[0].unchanged).toBe(true);
  expect(h.call("query", { status: "archived", detail: true }).items[0].item.notes.results[0]).toContain("result.md");
  expect(h.call("query").total).toBe(3);
  h.w.projectFileAction(h.session, "derive plan closed1 copy");
  expect(h.w.getState(h.session, "copy").plan).toContain("- [ ] 1. a");
  expect(h.w.getState(h.session, "copy").approvedDigest).toBeUndefined();
});

test("localized revision preserves free sections, same-name evidence, source references and independent progress", () => {
  const h = harness(), path = h.save("patch"), file = join(h.directory, path);
  const example = "## 调查\n\n- [x] unrelated example\n\n".replaceAll("\n", "\n");
  const source = readFileSync(file, "utf8");
  const free = source.match(/## 背景与方案[\s\S]*?(?=## 非目标)/)![0];
  writeFileSync(file, source.replace(free, "").replace("## 验收", free + example + "## 验收"));
  const ref = () => ({ path, digest: h.call("query", { path }).items[0].digest });
  const old = ref();
  h.call("patch", { ...old, task: "task-1", done: true, evidence: "proof.md" });
  expect(() => h.call("patch", { ...old, stopPoint: "stale" })).toThrow(/changed/);
  const other = h.attach("reader");
  other.call("select", ref());
  other.call("patch", { ...ref(), task: "task-2", text: "b", add: ["c"], check: "review report", reason: "split" });
  other.call("patch", { ...ref(), stopPoint: "await result" });
  const item = other.call("query", { path, detail: true }).items[0].item;
  expect(item.notes.marks[0]).toMatchObject({ id: "task-1", done: true, evidence: ["proof.md"] });
  expect(item.definition.tasks).toEqual(["a", "b", "c"]);
  expect(item.definition.checks[0].task).toBe("task-2");
  expect(readFileSync(file, "utf8")).toContain(example);
  expect(item.revision).toBe(1);
  expect(() => h.call("patch", { ...ref(), task: "unknown", done: true })).toThrow(/missing/);
  h.w.setMode(h.session, "plan", "bound", 0);
  expect(() => h.call("patch", { ...ref(), stopPoint: "forbidden" })).toThrow(/permission/);
});

test("manual scope changes rebase once, keep examples verbatim and never resurrect old ticks", () => {
  const h = harness(), path = h.save("edited"), file = join(h.directory, path);
  const read = () => h.call("query", {path, detail:true}).items[0];
  const patch = (args: object) => h.call("patch", {path, digest:read().digest, ...args});
  patch({task:"task-1",done:true,evidence:"old proof"});
  const demo = "## Demo\n- [x] unrelated <!-- task:task-1 -->\n- [x] example <!-- task:demo -->\n\n";
  writeFileSync(file, readFileSync(file,"utf8").replace("a <!-- task:task-1", "renamed <!-- task:task-1").replace("## 风险",demo+"## 风险"));
  patch({stopPoint:"checkpoint"});
  expect(read().item.notes.marks[0]).toMatchObject({text:"renamed",done:false,evidence:[]});
  patch({task:"task-1",done:true,evidence:"new proof"});
  writeFileSync(file,readFileSync(file,"utf8").replace("- ok\n", "- stricter\n"));
  patch({task:"task-2",done:true,evidence:"fresh"});
  patch({stopPoint:"again"});
  const item = read().item;
  expect(item.notes.marks[0]).toMatchObject({done:false,evidence:[]});
  expect(item.notes.marks[1]).toMatchObject({done:true,evidence:["fresh"]});
  expect(item.definition.acceptance).toEqual(["stricter"]);
  expect(item.notes.revisions.filter((s:string)=>s.startsWith("Markdown:")).length).toBe(2);
  saveProjectWorkflowFile(h.directory,item,h.ledger.workflowFileIndex(h.directory),true);
  expect(readFileSync(file,"utf8")).toContain(demo);
});

test("damaged supervised Plan blocks only dependent Goal until exact scope repaired", async () => {
  const h = harness(), session = h.session;
  const approved = transitionStatus(renderPlan(plan, "now"), "approved", "now");
  const closed = transitionStatus(tickTask(tickTask(approved, 1, "now"), 2, "now"), "done", "now");
  const planCompletion = { digest: digestPlan(closed), evidence: [{ criterion: "ok", pass: true, evidence: "result.md" }], checks: [] };
  const goal: any = { description: "confirm", checks: [{ kind: "contains", file: "proof.md", text: "yes" }], startedAt: Date.now(), elapsedMinutes: 0, turnsUsed: 0, maxTurns: 3, maxMinutes: 5 };
  goal.authorization = goalDigest(goal);
  const state = { session, object: "watch", mode: "solo", generation: 1, revision: 1, stopped: false, paused: false, consumed: [], plan: closed, planCompletion, goal };
  h.ledger.workflowBind(session, 1, session, "watch", JSON.stringify(state));
  const other = h.save("independent");
  const row = h.call("query", { status: "completed", kind: "plan" }).items[0];
  const file = join(h.directory, row.path), raw = readFileSync(file, "utf8");
  writeFileSync(join(h.directory, "proof.md"), "yes");
  for (const edit of [raw.replace("task:task-1", "task:task-2"), raw.replace("- [x] a", "- [?] a"), raw.replace(/- \[x\] a .+-->/, ""), raw.replace("## 验收", "## invalid")]) {
    writeFileSync(file, edit);
    await expect(h.w.completeGoal(session, "watch")).rejects.toThrow(/restore|Restore/);
    expect(h.w.getState(session, "watch").goal?.completed).not.toBe(true);
    expect(readFileSync(file, "utf8")).toBe(edit);
  }
  const { digest } = h.call("query", { path: other }).items[0];
  h.call("patch", { path: other, digest, task: "task-1", evidence: "independent.md" });
  writeFileSync(file, raw);
  expect((await h.w.completeGoal(session, "watch")).failures).toEqual([]);
  expect(h.call("query", { path: other, detail: true }).items[0].item.notes.marks[0].evidence).toEqual(["independent.md"]);
});

test("suggestions leave terms intact; decided withdrawal keeps sibling evidence and rejects stale writes", () => {
  const h = harness(), path = h.save("terms");
  const read = () => h.call("query", { path, detail: true }).items[0];
  const patch = (p: object) => h.call("patch", { path, digest: read().digest, ...p });
  patch({ task: "task-2", done: true, evidence: "verified" });
  const prior = read();
  patch({ suggestion: "lower threshold?" });
  expect(read().item.definition).toEqual(prior.item.definition);
  expect(read().item.revision).toBe(prior.item.revision);
  expect(() => h.call("patch", { path, digest: prior.digest, task: "task-1", remove: true })).toThrow();
  expect(patch({ task: "task-1", remove: true, reason: "user withdrew compatibility", add: ["cache"] }).changed[0]).toBe("removed:task-1");
  const { item } = read();
  expect(item.notes.marks[0]).toMatchObject({ id: "task-2", done: true, evidence: ["verified"] });
  expect(item.notes.history[0].id).toBe("task-1");
  expect(item.definition.tasks).toEqual(["a", "cache"]);
});

test("partial semantic write leaves the actual version recoverable without replay", async () => {
  const { patchOriginal } = await import("../src/forge/workflows/project-work.js");
  const h = harness(), path = h.save("amend");
  const read = () => h.call("query", { path, detail: true }).items[0];
  const index = h.ledger.workflowFileIndex(h.directory);
  const change = { path, digest: read().digest, task: "task-1", text: "cache", reason: "user added caching" };
  expect(() => patchOriginal(h.directory, { get: index.get.bind(index), put() { throw Error("index unavailable"); } }, change)).toThrow(/file saved, index failed/);
  expect(read().item.definition.tasks).toEqual(["cache", "a"]);
  expect(() => h.call("patch", change)).toThrow(/changed/);
  h.call("reindex", { path, digest: read().digest });
  expect(read().item.revision).toBe(1);
  expect(h.w.snapshot(h.session)).toEqual([]);
});


test("six Plan Goal uses ledger acceptance, independent checkbox stop, archive and versioned scope", async () => {
  const h = harness(), session = h.session;
  const approved = transitionStatus(renderPlan(plan, "now"), "approved", "now");
  const checked = tickTask(tickTask(approved, 1, "now"), 2, "now");
  const closed = transitionStatus(checked, "done", "now");
  const planCompletion = { digest: digestPlan(closed), evidence: [{ criterion: "ok", pass: true, evidence: "result.md" }], checks: [] };
  for (let n = 0; n < 6; n++) {
    const object = "run" + n;
    h.ledger.workflowBind(session, 1, session, object, JSON.stringify({ session, object, mode: "solo", generation: 1, revision: 1, stopped: false, paused: false, consumed: [],
      plan: n < 4 ? closed : n === 4 ? approved : checked, ...(n < 4 && { planCompletion }) }));
  }
  const refs = () => h.call("query", { status: "all", kind: "plan" }).items.map((r: any) => ({ ...r, stop: "accepted" })).sort((a: any, b: any) => a.id.localeCompare(b.id));
  const six = refs();
  const goal: any = { id: "watch", binding: { provider: "fixture", modelId: "fixture", source: "explicit" }, description: "confirm", checks: [], startedAt: Date.now(), elapsedMinutes: 13, turnsUsed: 27, maxTurns: 60, maxMinutes: 90, noProgress: 0,
    scope: freezeScope(h.directory, six) };
  goal.authorization = goalDigest(goal);
  h.ledger.workflowBind(session, 1, session, "watch", JSON.stringify({ session, object: "watch", mode: "solo", generation: 1, stopped: false, paused: false, consumed: [], goal }));
  const status = () => h.w.scopeStatus(h.w.getState(session, "watch").goal!);
  expect(status().evidence).toHaveLength(4);
  expect((await h.w.completeGoal(session, "watch")).failures).toEqual([expect.stringContaining("unchecked"), expect.stringContaining("acceptance")]);
  h.save("seventh"); h.call("archive", [six[0]]);
  expect(status().evidence).toHaveLength(4);
  const path = join(h.directory, six[1].path), raw = readFileSync(path, "utf8");
  for (const changed of [raw.replace(six[1].id, "replacement"), raw.replace("[x] a", "[x] b"), "broken"]) {
    writeFileSync(path, changed); expect(status().failures).toHaveLength(3);
  }
  writeFileSync(path, raw);
  const state = h.w.getState(session, "watch");
  state.goal!.supervisionPaused = true;
  const next = refs().filter((r: any) => six.some((s: any) => s.id === r.id) && r.id !== six[4].id);
  next[4].stop = "checked";
  reviseScope(state.goal!, freezeScope(h.directory, next, 2), "explicit change");
  const saved = h.w.replace(state, state.generation);
  expect(saved.goal).toMatchObject({ turnsUsed: 27, elapsedMinutes: 13, supervisionPaused: true, scopeHistory: [{ reason: "explicit change" }] });
  expect(status().failures).toEqual([]);
  expect(status().evidence[4]).toContain("not acceptance");
  await expect(h.w.completeGoal(session, "watch")).rejects.toThrow(/active/);
  saved.goal!.supervisionPaused = false; h.w.replace(saved, saved.generation);
  await h.w.settlePendingGoals(session, () => true);
  const done = h.w.getState(session, "watch");
  expect(done.goal?.completed).toBe(true);
  await h.w.settlePendingGoals(session, () => true);
  expect(h.w.getState(session, "watch")).toEqual(done);
  expect(h.w.getState(session, "run5").planCompletion).toBeUndefined();
});

test("scoped supervision charges only matching live turns, not duplicate/late events or idle settlement", async () => {
  const h = harness(), session = h.session, object = "supervise";
  const path = h.save("selected");
  const ref = h.call("query", { path }).items[0];
  const binding = { provider: "fixture", modelId: "fixture", source: "explicit" };
  const goal: any = { id: object, binding, description: "confirm", checks: [], startedAt: Date.now(), elapsedMinutes: 13, turnsUsed: 26, maxTurns: 60, maxMinutes: 90, noProgress: 0,
    scope: freezeScope(h.directory, [{ ...ref, stop: "checked" }]), continuationEvents: ["initial"] };
  goal.scopeObservation = JSON.stringify(h.w.scopeStatus(goal));
  goal.authorization = goalDigest(goal);
  h.ledger.workflowBind(session, 1, session, object, JSON.stringify({ session, object, mode: "solo", generation: 1, stopped: false, paused: false, consumed: [], goal }));
  expect(h.w.beginGoalActivity(session, object, object, "wake")).toBe(true);
  for (const id of ["wake", "wake", "other"]) h.w.accountGoalActivity(session, object, id, { turnId: "t" });
  h.w.accountGoalActivity(session, object, "wake", { aborted: false });
  h.w.accountGoalActivity(session, object, "wake", { turnId: "late" });
  const prior = h.w.getState(session, object);
  await h.w.settlePendingGoals(session, () => true);
  expect(h.w.getState(session, object)).toEqual(prior);
  expect(prior.goal).toMatchObject({ binding, turnsUsed: 27, continuationEvents: ["initial"] });
  const elapsed = prior.goal!.elapsedMinutes;
  h.call("patch", { path, digest: ref.digest, task: "task-1", done: true, evidence: "partial" });
  await h.w.settlePendingGoals(session, () => true);
  const next = h.w.getState(session, object);
  expect(next.goal?.continuationEvents).toHaveLength(2);
  expect(next.goal).toMatchObject({ binding, turnsUsed: 27, elapsedMinutes: elapsed });
  next.goal!.supervisionPaused = true; next.userIntervened = true;
  reviseScope(next.goal!, freezeScope(h.directory, [{ ...h.call("query", {path}).items[0], stop: "accepted" }], 2), "require delivery");
  h.w.replace(next, next.generation);
  expect(h.w.getState(session, object)).toMatchObject({ userIntervened: true, goal: { supervisionPaused: true, binding, turnsUsed: 27, elapsedMinutes: elapsed } });
});


test("Plan progress batch persists together, rejects stale and invalid batches without writes", () => {
  const h = harness(), path = h.save("batch");
  const row = () => h.call("query", { status: "all", path, detail: true }).items[0];
  const first = row(), marks = first.item.notes.marks;
  const saved = h.call("patch", { path, digest: first.digest, changes: marks.map((m: any) => ({ id: m.id, done: true })) });
  expect(row().item.notes.marks.map((m: any) => m.done)).toEqual([true, true]);
  const before = readFileSync(join(h.directory, path), "utf8");
  expect(() => h.call("patch", { path, digest: first.digest, changes: [{ id: marks[0].id, done: false }] })).toThrow();
  expect(() => h.call("patch", { path, digest: saved.digest, changes: [{ id: marks[0].id, done: false }, { id: "missing", done: true }] })).toThrow();
  expect(readFileSync(join(h.directory, path), "utf8")).toBe(before);
  h.call("patch", { path, digest: saved.digest, changes: [{ id: marks[0].id, done: false }] });
  expect(row().item.notes.marks.map((m: any) => m.done)).toEqual([false, true]);
  const latest = row(), unchanged = readFileSync(join(h.directory, path), "utf8");
  h.w.setMode(h.session, "plan", "bound", 0);
  expect(() => h.call("patch", { path, digest: latest.digest, changes: [{ id: marks[1].id, done: false }] })).toThrow(/permission/);
  expect(readFileSync(join(h.directory, path), "utf8")).toBe(unchanged);
});
