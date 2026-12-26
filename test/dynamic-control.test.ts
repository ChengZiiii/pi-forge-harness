import { expect, it, vi } from "vitest";
import { canAdvance, canJoin, cancelBranch, reserveFlight, resumeWait, selectRoot, settleFlight, type RootControl } from "../src/forge/workflows/dynamic/control.js";
import { emptyOverlay, installFill, readFill, requestFill, retireFill, type Site } from "../src/forge/workflows/dynamic/hole.js";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";
import { previewRevision, type RevisionContext } from "../src/forge/workflows/dynamic/revision.js";

const owner = { project: "p", session: "s", ownerEpoch: 1 };
const root = (runId: string): RootControl => ({ ...owner, runId, frozen: false, paused: false, supervisionPaused: false, waits: [], flights: [], cancelled: [] });
it("keeps local waits separate from supervision and dispatch fences", () => {
  const a = root("a");
  a.supervisionPaused = true;
  const wait = { path: ["1"], requestId: "ask", generation: 1, reason: "approval" as const, event: "approved", next: "approve" };
  a.waits.push(wait);
  expect(canAdvance(a, ["1", "child"])).toBe(false);
  expect(canAdvance(a, ["10"])).toBe(true);
  expect(resumeWait(a, { ...wait, reason: "background" })).toBe(false);
  expect(resumeWait(a, { ...wait, generation: 2 })).toBe(false);
  a.paused = true;
  expect(resumeWait(a, wait)).toBe(true);
  expect(resumeWait(a, wait)).toBe(false);
  expect(canAdvance(a, ["10"])).toBe(false);
  a.paused = false;
  expect(canJoin(a, [["1"], ["10"]])).toBe(true);
});
it("keeps ambiguous controls inert, holds contested writes until confirmed stop", () => {
  const a = root("a"), b = root("b"), roots = [a,b];
  expect(() => selectRoot(roots, owner)).toThrow();
  expect(() => selectRoot(roots, { ...owner, session: "other" }, "a")).toThrow();
  const claim = (id: string, resource: string, cap = 2) => reserveFlight(roots, owner, id, { path: ["1", "child"], attempt: id, writes: [resource] }, cap, 1);
  expect(claim("b", "src/lib")).toBe(true);
  expect(claim("a", "other", 1)).toBe(false);
  expect(claim("a", "Src")).toBe(false);
  expect(cancelBranch(selectRoot(roots, owner, "b"), ["1"])).toEqual(["b"]);
  expect(settleFlight(b, "b", false)).toBe(false);
  expect(claim("a", "src")).toBe(false);
  expect(settleFlight(b, "b", true)).toBe(false);
  expect(canJoin(b, [["1"]])).toBe(false);
  expect(canAdvance(b, ["10"])).toBe(true);
  expect(claim("a", "src")).toBe(true);
  a.paused = true;
  expect(settleFlight(a, "a", true)).toBe(true);
});
const task = { role: "reader", description: "inspect", acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [] };
const group = (inputs: object, output: string) => ({ mode: "solo", inputs, result: "job", tasks: { job: { ...task, output } } });
const bindings = JSON.stringify({ roles: ["reader"], inputs: {}, modules: {}, questions: {}, artifacts: {},
  groups: { surveyGroup: group({}, "string"), reviewGroup: group({ report: "string" }, "bool") },
  checks: { suite: { entry: "suite", args: [], cwd: ".", timeout: 10, artifacts: [] } } });
const survey = { id: "survey", op: "stage", mode: "solo", group: "surveyGroup", args: {} };
const hole: Site["hole"] = { op: "hole", id: "next", inputs: { report: "survey" }, returns: "bool", groups: ["reviewGroup"], checks: [], maxSteps: 12, maxFills: 2 };
const program = { v: 1, limits: { steps: 32, parallel: 1, attempts: 16, seconds: 600, fills: 2 }, body: [survey, hole], final: ["suite"] };
const preview = parseProgram(JSON.stringify(program), bindings);
const site: Site = { ...owner, runId: "a", revision: "1", staticSiteId: "next", instancePath: "next/1", inputs: { report: { type: "string", value: "first" } }, hole, depth: 1, ancestors: [] };
const review = { id: "r", op: "stage", mode: "solo", group: "reviewGroup", args: { report: "report" } };
const answer = JSON.stringify({ body: [review], return: "r" });
it("charges corrections once, installs once and binds subsequent iterations independently", () => {
  const o = emptyOverlay(), charge = vi.fn(), check = vi.fn(() => true);
  const first = requestFill(o, site, "first", 20, charge)!;
  expect(requestFill(o, site, "duplicate", 20, charge)).toBeUndefined();
  for (const bad of [answer.replace('"report":"report"','"report":"survey"'), answer.replace('"r"}', '"other"}'), answer.replace('{"body"', '{"author":"reader","body"'), JSON.stringify({ body: [{ ...hole, inputs: { report: "report" } }], return: "next" })]) {
    expect(() => installFill(preview, o, site, first, bad, 1, check)).toThrow();
  }
  expect(check).not.toHaveBeenCalled();
  expect(o.installed).toHaveLength(0);
  retireFill(o, first.requestId);
  const second = requestFill(o, site, "second", 20, charge)!;
  expect(() => installFill(preview, o, site, first, answer, 2, check)).toThrow();
  expect(() => installFill(preview, o, site, second, answer, 2, () => false)).toThrow();
  expect(installFill(preview, o, site, second, answer, 2, check)).toBe(true);
  expect(installFill(preview, o, site, second, answer, 2, check)).toBe(false);
  expect(() => installFill(preview, o, site, second, answer + " ", 2, check)).toThrow();
  const next: Site = { ...site, instancePath: "next/2", inputs: { report: { type: "string", value: "second" } } };
  expect(requestFill(o, next, "third", 20, charge)).toBeUndefined();
  expect(readFill(structuredClone(o), next)).toEqual(JSON.parse(answer));
  expect(charge).toHaveBeenCalledTimes(2);
});
it("tail corrections cannot borrow a new ancestor allowance", () => {
  const o = emptyOverlay(), charge = vi.fn();
  const request = requestFill(o, site, "parent", 10, charge)!;
  const tail = { ...hole, id: "tail", maxFills: 1, maxSteps: 5, inputs: { report: "report" } };
  installFill(preview, o, site, request, JSON.stringify({ body: [review, tail], return: "tail" }), 1, () => true);
  const child = { ...site, staticSiteId: "next/tail", ancestors: [{ id: "next", maxFills: 2 }], hole: tail };
  requestFill(o, child, "child", 10, charge);
  retireFill(o, "child");
  expect(o.charges[1].sites).toEqual(["next", "next/tail"]);
  expect(() => requestFill(o, child, "again", 10, charge)).toThrow();
});
it("invalidates changed evidence transitively and preserves predecessor expenditure", () => {
  const keys = Array.from({ length: 5 }, (_, i) => ({ instance: `W${i+1}`, task: `T${i}`, input: "in", permission: "read", artifacts: "file", checks: "suite", dependencies: i ? [`W${i}`] : [] }));
  const original = { ...program, body: keys.map(k => ({ ...survey, id: k.instance })) };
  const revised = JSON.stringify({ ...original, body: [...original.body.slice(0,4), { ...survey, id: "retry" }] });
  const ctx: RevisionContext = { predecessor: "a", original: parseProgram(JSON.stringify(original), bindings), spent: { steps: 5, attempts: 5, milliseconds: 5000, fills: 1 },
    results: keys.map((k,i) => ({ ...k, receipt: k.instance, status: i === 4 ? "failed" : "accepted" })),
    project: () => keys, withinBasis: () => true, revalidate: () => true,
    residual: (p, reused) => ({ steps: p.bounds.steps - reused.size, attempts: p.bounds.attempts - reused.size, fills: 0 }) };
  expect(previewRevision(ctx, revised, bindings)).toMatchObject({ status: "handoff", invalidated: ["W5"], reuse: { W1: "W1", W2: "W2", W3: "W3", W4: "W4" }, remaining: { steps: 27, attempts: 11, fills: 1, milliseconds: 595000 } });
  for (const field of ["permission", "artifacts", "checks", "input"]) {
    expect(previewRevision({ ...ctx, project: () => keys.map((k,i) => i === 1 ? { ...k, [field]: "changed" } : k) }, revised, bindings)).toMatchObject({ invalidated: ["W2", "W3", "W4", "W5"] });
  }
  expect(previewRevision({ ...ctx, withinBasis: () => false }, revised, bindings).status).toBe("review");
  expect(() => previewRevision(ctx, revised.replace('"stage"','"eval"'), bindings)).toThrow();
  ctx.results[4].status = "unknown";
  expect(() => previewRevision(ctx, revised, bindings)).toThrow();
});
