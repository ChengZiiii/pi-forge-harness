import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLocalFragment, parseProgram } from "../src/forge/workflows/dynamic/program.js";
import { evaluateLocal, preflightLocal } from "../src/forge/workflows/dynamic/local-read.js";
import { advanceEngine, type EngineState } from "../src/forge/workflows/dynamic/engine.js";
import { transform } from "../src/forge/workflows/dynamic/local.js";
import { dynamicEval } from "../src/forge/workflows/dynamic/eval.js";
import { setSessionPermissionOverride } from "../src/forge/permission-mode.js";

const limits = { steps: 16, attempts: 12, seconds: 30, parallel: 1 };
const bindings = JSON.stringify({ roles: [], groups: {}, modules: { docs: ["docs"] }, questions: {}, artifacts: {},
  inputs: { sample: { type: "int", value: 7 }, rows: { type: { list: { record: { n: "int", k: "string" } }, max: 4 }, value: [] } },
  checks: { suite: { entry: "suite.mjs", args: [], timeout: 5, cwd: ".", artifacts: [] } } });
const fragment = (body: unknown[]) => JSON.stringify({ v: 1, limits, body, final: [] });
const program = (body: unknown[]) => JSON.stringify({ v: 1, limits, body, final: ["suite"] });
const read = { op: "local.read", id: "readDoc", module: "docs", path: "docs/a.txt", bytes: 6, lines: 1 } as const;
const projection = { op: "local.checkResult", id: "code", ref: "probe", equalsExit: 7 } as const;
const check = { id: "probe", op: "check", ref: "suite" };
const state: EngineState = { runId: "r", revision: 1, ownerEpoch: 1, instances: {} };

it("keeps trial scoped to the trusted root and respects read access in each permission mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "dynamic-eval-"));
  const other = mkdtempSync(join(tmpdir(), "dynamic-eval-other-"));
  const session = "dynamic-eval-permission-test";
  try {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "a.txt"), "abcdef");
    const draft = JSON.stringify({ program: fragment([read]), bindings });
    for (const mode of ["standard", "readOnly", "yolo"] as const) {
      setSessionPermissionOverride(session, mode);
      expect(() => dynamicEval(draft, dir, process.platform === "win32" ? dir.toLowerCase() : dir, true, session)).not.toThrow();
      expect(() => dynamicEval(draft, dir, dir, false, session)).toThrow(/eval.read/);
      expect(() => dynamicEval(draft, dir, other, true, session)).toThrow(/eval.permission/);
      expect(() => dynamicEval(draft, dir, undefined, true, session)).toThrow(/eval.session/);
    }
  } finally {
    setSessionPermissionOverride(session, undefined);
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

it("keeps a visible bounded result when a trial result is large", () => {
  const dir = mkdtempSync(join(tmpdir(), "dynamic-eval-large-"));
  try {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "a.txt"), '"'.repeat(7000));
    const draft = JSON.stringify({ program: fragment([{ ...read, bytes: 7000 }]), bindings });
    const result = dynamicEval(draft, dir, dir, true);
    expect(result.truncated).toBe(true);
    expect(result.excerpt).toContain('\\"'.repeat(100));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(14000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("preflights the entire local grammar and budgets without opening files", () => {
  expect(parseProgram(program([read]), bindings).bounds).toEqual({ steps: 2, attempts: 2, fills: 0 });
  for (const invalid of [{ path: "../x" }, { path: "C:/x" }, { path: "other" }, { bytes: 8193 }, { lines: 129 },
    { op: "local.js" }, { expression: "x" }, { op: "git.status", args: [] }]) {
    expect(() => parseProgram(program([{ ...read, ...invalid }]), bindings)).toThrow();
  }
  for (const step of [check, { op: "stage" }, { op: "ask" }, { op: "hole" }]) {
    expect(() => parseLocalFragment(fragment([read, { ...step, id: "blocked" }]), bindings)).toThrow(/read-only/);
  }
  expect(() => parseProgram(program([projection]), bindings)).toThrow(/ref/);
  expect(() => parseProgram(program([check, projection, { op: "if", id: "ifExit", test: "code.exit", then: [read], else: [read] }]), bindings)).toThrow(/test/);
  expect(() => parseProgram(program([read]).replace('"attempts":12', '"attempts":1'), bindings)).toThrow(/budget/);
});

it("fixes lexical order, truncates paths and content, rejects link escape", () => {
  const dir = mkdtempSync(join(tmpdir(), "dynamic-local-"));
  try {
    mkdirSync(join(dir, "docs")); mkdirSync(join(dir, "outside"));
    for (const name of ["b", "a"]) writeFileSync(join(dir, "docs", `${name}.txt`), "abcdefghi");
    const b = parseProgram(program([read]), bindings).bindings;
    expect(evaluateLocal(dir, b, read, {})).toEqual({ text: "abcdef", truncated: true });
    const glob = { id: "paths", op: "local.glob", module: "docs", max: 1, pattern: ".txt" } as const;
    expect(evaluateLocal(dir, b, glob, {})).toEqual({ items: ["docs/a.txt"], truncated: true });
    expect(evaluateLocal(dir, b, { ...glob, op: "local.grep", pattern: "def" }, {})).toEqual({ items: [{ path: "docs/a.txt", line: 1, snippet: "abcdefghi" }], truncated: true });
    symlinkSync(join(dir, "outside"), join(dir, "docs", "escape"), "junction");
    expect(() => preflightLocal(dir, b, [{ ...read, path: "docs/escape/x" }])).toThrow(/module/);
    expect(() => evaluateLocal(dir, b, glob, {})).toThrow(/link/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("uses exact scalar keys, stable ties and no custom predicate", () => {
  const rows = [{ n: 2, k: "z" }, { n: 1, k: "a" }, { n: 2, k: "b" }];
  const base = { id: "order", over: "rows", field: "n" };
  const sort = { ...base, op: "local.sort", order: "desc" } as const;
  expect(transform(sort, { rows })).toEqual([rows[0], rows[2], rows[1]]);
  expect(transform({ ...base, op: "local.unique" }, { rows })).toEqual(rows.slice(0, 2));
  expect(transform({ ...base, op: "local.stats", aggregate: "sum" }, { rows })).toBe(5);
  expect(transform({ ...base, op: "local.select", compare: "lt", value: 2 }, { rows })).toEqual([rows[1]]);
  for (const invalid of [{ ...sort, comparator: "fn" }, { ...sort, field: "n+1" }, { ...base, op: "local.select", compare: "eq", value: "2" }])
    expect(() => parseLocalFragment(fragment([invalid]), bindings)).toThrow();
});

it("uses one verified check settlement per instance, replay skips reads and unhandled exits block", () => {
  const parse = (handled: boolean) => parseProgram(program([check, projection, ...(handled ? [{ op: "if", id: "route", test: "code.matched", then: [read], else: [{ ...read, id: "other" }] }] : [])]), bindings);
  for (const handled of [false, true]) {
    const preview = parse(handled), first = advanceEngine(preview, state);
    const next = advanceEngine(preview, first.state, { ...first.ready[0], kind: "check", stopped: true, exitCode: 7, evidence: "receipt" });
    if (!handled) { expect(next.state.instances[first.ready[0].key].state).toBe("blocked"); continue; }
    expect(next.ready[0].args.exit).toBe(7);
    const projected = advanceEngine(preview, next.state, { ...next.ready[0], kind: "local", raw: JSON.stringify(transform(projection, next.ready[0].args)), evidence: "projection" });
    expect(projected.ready[0].step.id).toBe("readDoc");
    const done = advanceEngine(preview, projected.state, { ...projected.ready[0], kind: "local", raw: JSON.stringify({ text: "a", truncated: false }), evidence: "read" });
    expect(done.ready[0].path).toBe("final/0");
    expect(advanceEngine(preview, JSON.parse(JSON.stringify(done.state))).ready).toEqual([]);
  }
});
