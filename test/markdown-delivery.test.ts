import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { capture } from "../src/forge/workflows/dynamic/artifacts.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { digest, DynamicStore } from "../src/forge/workflows/dynamic/store.js";
import { writeWorkflowDelivery, readWorkflowDelivery, setDeliveryDeclaration } from "../src/forge/workflows/markdown-delivery.js";
import { attachDeliveryTrigger } from "../src/forge/workflows/delivery-trigger.js";
import type { WorkflowState } from "../src/forge/workflows/workflow-types.js";
import { ForgeLedger } from "../src/forge/ledger.js";

it("protects managed Markdown and preserves notes using a real SQLite DynamicStore", () => {
  const project = mkdtempSync(join(tmpdir(), "delivery-")), dbFile = join(project, "ledger.sqlite");
  const ledger = new ForgeLedger(dbFile);
  try {
    ledger.createRun({ runId: "controller", project, parentSession: "session" });
    const generation = ledger.acquireControl("controller", "owner");
    const store = new DynamicStore<any>(ledger, "controller", generation, "session", project);
    mkdirSync(join(project, "docs")); writeFileSync(join(project, "docs", "result.md"), "independently reviewed artifact\n");
    const preview = { program: { v: 1, limits: { steps: 4, attempts: 4, parallel: 1, seconds: 30 }, body: [{ id: "deliver", op: "stage", mode: "solo", group: "work", args: {} }], final: ["suite"] }, bindings: {
      roles: ["reader"], inputs: {}, modules: {}, groups: { work: { mode: "solo", inputs: {}, tasks: { job: { role: "reader", description: "write artifact", acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [], output: "bool" } }, result: "job" } },
      questions: {}, artifacts: { result: "docs/result.md", missing: "docs/missing.md" }, checks: { suite: { entry: "verify.mjs", args: [], cwd: ".", timeout: 10, artifacts: ["result"] } } } };
    const definition = { source: "approved", version: "v1", decisionId: "decision", revision: digest(preview.program), preview };
    const artifact = { key: "result", path: "docs/result.md", size: 36, sha256: "a".repeat(64), identity: "fixture", provenance: "receipt", instance: "node", attempt: "attempt", root: "root", revision: definition.revision };
    const checked = { ref: "suite", attempt: "attempt", root: "root", revision: definition.revision, command: "command", manifest: "manifest", exit: 0 };
    const completed: any = { attempts: [{ id: "attempt", instance: "node", dispatch: "dispatch", sent: true, resumed: false, receipt: { id: "receipt", result: JSON.stringify(checked) }, stop: "observed", acceptance: "accepted" }], instances: ["body/deliver"], required: ["body/deliver"], expansionComplete: true,
      artifacts: [artifact], checks: [checked], complete: true, engine: { runId: "first", revision: 1, ownerEpoch: 1, instances: { node: { path: "body/deliver", state: "accepted", intent: { key: "node", path: "body/deliver", step: { id: "deliver", op: "stage", mode: "solo", group: "work", args: {} }, args: {}, requestId: "request", ownerEpoch: 1 } } } } };
    store.create("first", definition, completed);
    const object = (rootId: string): WorkflowState => ({ session: "session", object: "task", generation: 1, rootId, targetId: "definition", proposalKind: "composite", composite: { record: { proposal: { kind: "composite", mode: "solo", adapterId: "dynamic.test" } } } as any, mode: "solo", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: rootId, owner: "session", objective: "task", revision: 1, seats: 1, state: "closed", tasks: [], ownedChildren: [] } });
    const first = object("first"), index = ledger.workflowFileIndex(project);
    setDeliveryDeclaration(project, index, "first", { path: "docs/report.md", required: true });
    const failed = writeWorkflowDelivery({ project, state: first, store, index, trigger: "completion", writable: false });
    expect(failed).toMatchObject({ status: "failed", required: true, delivered: false, path: "docs/report.md" });
    const retry = writeWorkflowDelivery({ project, state: first, store, index, trigger: "completion", writable: true });
    expect(retry).toMatchObject({ status: "written", path: "docs/report.md" });
    const result = writeWorkflowDelivery({ project, state: first, store, trigger: "completion", writable: true });
    expect(result.status).toBe("written");
    const rel = (result as any).path, report = join(project, rel);
    let raw = readFileSync(report, "utf8");
    expect(raw).toContain("不可用（未登记、缺失"); expect(raw).toContain("未执行或无可核实回执");
    expect(writeWorkflowDelivery({ project, state: first, store, trigger: "completion", writable: true }).status).toBe("unchanged");
    expect(readWorkflowDelivery(project, "first").status).toBe("available");
    const human = "\nHuman notes retained.\n"; writeFileSync(report, raw + human);
    expect((writeWorkflowDelivery({ project, state: first, store, trigger: "completion", writable: true }) as any).status).toBe("unchanged");
    raw = readFileSync(report, "utf8"); expect(raw.endsWith(human)).toBe(true);
    const forged = raw.replace("未执行或无可核实回执", "已通过 (human tampering)"); writeFileSync(report, forged);
    const conflict = writeWorkflowDelivery({ project, state: first, store, trigger: "completion", writable: true });
    expect(conflict.status).toBe("failed"); expect((conflict as any).recovery).toContain("未执行或无可核实回执"); expect(readFileSync(report, "utf8")).toBe(forged);
    writeFileSync(report, raw);
    expect(writeWorkflowDelivery({ project, state: first, store, trigger: "refresh", writable: true }).status).toBe("skipped");
    expect(writeWorkflowDelivery({ project, state: first, store, trigger: "handoff", writable: false }).status).toBe("failed");
    expect(writeFileSync(join(project, "not-md.md"), "Human content")).toBeUndefined();
    expect(writeWorkflowDelivery({ project, state: first, store, trigger: "completion", writable: true, reportPath: "not-md.md" }).status).toBe("written");
    expect(readFileSync(join(project, "not-md.md"), "utf8")).toContain("Human content");
    expect(writeWorkflowDelivery({ project, state: first, store, trigger: "completion", writable: true, reportPath: ".pi/forge/reports/../escape.md" }).status).toBe("failed");
  } finally { ledger.close(); rmSync(project, { recursive: true, force: true }); }
});

it("portable7 reports failed and invalid evidence, rejects late predecessors, and survives moving only files", () => {
  const project = mkdtempSync(join(tmpdir(), "portable7-")), moved = mkdtempSync(join(tmpdir(), "portable7-moved-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    mkdirSync(join(project, "docs")); writeFileSync(join(project, "docs", "result.md"), "artifact\n");
    const program = { v: 1, limits: { steps: 4, attempts: 4, parallel: 1, seconds: 30 }, body: [{ id: "deliver", op: "stage", mode: "solo", group: "work", args: {} }], final: ["failed", "stale"] };
    const preview = { program, bindings: { artifacts: { result: "docs/result.md" }, checks: { failed: {}, stale: {} } } };
    const revision = digest(program), secret = "portable7_SECRET_value";
    const definition: any = { source: "approved", version: "v1", decisionId: "decision", revision, preview };
    const attempt = (id: string, exit: number) => ({ id, instance: id, dispatch: id, stop: "observed", acceptance: "accepted", receipt: { id, result: { ref: id, attempt: id, root: "new", revision, exit, command: secret } } });
    const old: any = { root: "old", project, session: "session", runId: "old", seq: 1, definition, state: { attempts: [], artifacts: [], checks: [], complete: true } };
    const current: any = { ...old, root: "new", runId: "new", seq: 2, definition: { ...definition, succession: { predecessor: "old" } }, state: { attempts: [attempt("failed", 7), attempt("stale", 0)], artifacts: [], checks: [], complete: true, error: secret } };
    current.state.artifacts.push(capture(current, "failed", "result"));
    const store: any = { read: (id: string) => id === "old" ? old : current, successor: (id: string) => id === "old" ? current : undefined };
    const state = (rootId: string): WorkflowState => ({ session: "session", object: "task", generation: 1, rootId, targetId: "definition", proposalKind: "composite", composite: { record: { proposal: { kind: "composite", mode: "solo", adapterId: "dynamic.test" } } } as any, mode: "solo", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: rootId, owner: "session", objective: secret, revision: 1, seats: 1, state: "closed", tasks: [], ownedChildren: [] } });
    const index = ledger.workflowFileIndex(project), request = { project, state: state("new"), store, index, writable: true };
    expect(writeWorkflowDelivery({ ...request, trigger: "draft" }).status).toBe("skipped");
    expect(writeWorkflowDelivery({ ...request, trigger: "question" }).status).toBe("skipped");
    expect(readWorkflowDelivery(project, "old").status).toBe("unavailable");
    let nested: ReturnType<typeof writeWorkflowDelivery> | undefined;
    const interleaved = { ...index, put: (...args: Parameters<typeof index.put>) => { nested = writeWorkflowDelivery({ ...request, trigger: "completion" }); return index.put(...args); } };
    const result = writeWorkflowDelivery({ ...request, index: interleaved, trigger: "completion" });
    expect(result.status).toBe("written"); expect(nested).toMatchObject({ status: "failed", reason: "concurrent delivery update" });
    if (result.status !== "written") throw Error("report not written");
    const report = join(project, result.path), raw = readFileSync(report, "utf8");
    expect(raw).toContain("失败 exit=7"); expect(raw).toContain("证据失效"); expect(raw).toContain("前任，证据已失效");
    expect(raw).not.toContain(secret); expect(raw).toContain("[文件](../../../docs/result.md)");
    expect(writeWorkflowDelivery({ ...request, state: state("old"), trigger: "completion" })).toMatchObject({ status: "failed", reason: "predecessor is not the current successor" });
    expect(readFileSync(report, "utf8")).toBe(raw);
    mkdirSync(join(moved, "docs")); mkdirSync(join(moved, ".pi", "forge", "reports"), { recursive: true });
    renameSync(join(project, "docs", "result.md"), join(moved, "docs", "result.md")); renameSync(report, join(moved, result.path));
    const relocated = join(moved, result.path), before = statSync(relocated).mtimeMs;
    expect(readWorkflowDelivery(moved, "old")).toMatchObject({ status: "available", text: raw });
    expect(readFileSync(join(moved, "docs", "result.md"), "utf8")).toBe("artifact\n"); expect(statSync(relocated).mtimeMs).toBe(before);
  } finally { ledger.close(); rmSync(project, { recursive: true, force: true }); rmSync(moved, { recursive: true, force: true }); }
});

it("gap6 keeps same-named independent delivery chains separate and rejects a claimed path", () => {
  const project = mkdtempSync(join(tmpdir(), "delivery-chains-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    const index = ledger.workflowFileIndex(project);
    const state = (session: string): WorkflowState => ({ session, object: "same", generation: 1, plan: "same plan", planCompletion: { digest: "done", evidence: [], checks: [] }, mode: "solo", paused: false, stopped: false, consumed: [] });
    const first = writeWorkflowDelivery({ project, state: state("one"), index, trigger: "completion", writable: true });
    const second = writeWorkflowDelivery({ project, state: state("two"), index, trigger: "completion", writable: true });
    expect(first.status).toBe("written"); expect(second.status).toBe("written");
    if (first.status !== "written" || second.status !== "written") throw Error("delivery not written");
    expect(first.path).not.toBe(second.path);
    const original = readFileSync(join(project, first.path), "utf8");
    const other = readFileSync(join(project, second.path), "utf8");
    const reports = join(project, ".pi", "forge", "reports");
    const before = readdirSync(reports).sort();
    const conflict = writeWorkflowDelivery({ project, state: state("three"), index, trigger: "completion", writable: true, reportPath: first.path });
    expect(conflict).toMatchObject({ status: "failed", delivered: false, path: first.path });
    expect(readFileSync(join(project, first.path), "utf8")).toBe(original);
    expect(readFileSync(join(project, second.path), "utf8")).toBe(other);
    expect(readdirSync(reports).sort()).toEqual(before);
    const retry = writeWorkflowDelivery({ project, state: state("three"), index, trigger: "completion", writable: true });
    expect(retry.status).toBe("written");
    if (retry.status !== "written") throw Error("delivery retry not written");
    expect(retry.path).not.toBe(first.path);
    expect(retry.path).not.toBe(second.path);
  } finally { ledger.close(); rmSync(project, { recursive: true, force: true }); }
});

it.each(["plan", "goal"] as const)("triggers standalone %s completion and retries a required failure", async kind => {
  const project = mkdtempSync(join(tmpdir(), "delivery-trigger-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    let listener: ((change: { object: string }) => void) | undefined;
    const original = ledger.onWorkflowCommit.bind(ledger);
    ledger.onWorkflowCommit = callback => { listener = callback; return original(callback); };
    const base = { session: "session", object: kind, generation: 1, mode: "solo", paused: false, stopped: false, consumed: [] };
    let state = { ...base, ...(kind === "plan" ? { plan: "plan" } : { goal: { id: "goal", completed: false } }) } as WorkflowState;
    const results: string[] = []; let writable = false;
    const trigger = attachDeliveryTrigger({ ledger, project, session: "session", snapshot: () => [state],
      dynamicStore: () => { throw Error("standalone must not access dynamic store"); }, writable: () => writable, required: () => true,
      onResult: (_state, result) => { results.push(result.status); if (result.status === "failed") expect(result).toMatchObject({ required: true, delivered: false }); } });
    state = { ...state, ...(kind === "plan" ? { planCompletion: { digest: "done", evidence: [], checks: [] } } : { goal: { ...state.goal!, completed: true } }) };
    listener!({ object: kind }); await Promise.resolve(); expect(results).toEqual(["failed"]);
    writable = true; listener!({ object: kind }); await Promise.resolve(); expect(results).toEqual(["failed", "written"]);
    listener!({ object: kind }); await Promise.resolve(); expect(results).toEqual(["failed", "written"]);
    trigger.dispose();
  } finally { ledger.close(); rmSync(project, { recursive: true, force: true }); }
});

it.each(["crew", "swarm"] as const)("delivers a standalone %s by run id without rescanning unrelated rows", async mode => {
  const project = mkdtempSync(join(tmpdir(), "delivery-standalone-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    ledger.createRun({ runId: "r", project, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    const queries: Array<string | undefined> = [], results: string[] = [];
    const trigger = attachDeliveryTrigger({ ledger, session: "s", project, writable: () => true,
      snapshot: object => {
        queries.push(object);
        return ledger.workflowSnapshot("r", generation, "s", object).map(row => JSON.parse(row));
      }, dynamicStore: () => { throw Error("standalone"); }, onResult: (_, result) => results.push(result.status) });
    const state = { session: "s", object: mode, mode, generation: 1, swarm: { runId: "standalone-run", state: "closed", tasks: [] } };
    ledger.workflowBind("r", generation, "s", mode, JSON.stringify(state));
    await Promise.resolve();
    expect(results).toEqual(["written"]);
    const report = join(project, ".pi", "forge", "reports", "standalone-run.md");
    expect(readFileSync(report, "utf8")).toContain("root:standalone-run");
    ledger.workflowBind("r", generation, "s", "other", JSON.stringify({ session: "s", object: "other" }));
    await Promise.resolve();
    expect(queries).toEqual([undefined, mode, "other"]);
    expect(results).toEqual(["written"]);
    trigger.dispose();
  } finally { ledger.close(); rmSync(project, { recursive: true, force: true }); }
});
