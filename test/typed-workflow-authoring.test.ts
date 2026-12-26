import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readCandidate } from "../src/forge/workflows/dynamic/entry.js";
import { compileTypedWorkflow } from "../src/forge/workflows/dynamic/typed-compiler.js";
import { prepareAuthoringEnvelope, sourceDraftStatus } from "../src/forge/workflows/dynamic/typed-adapter.js";

const bindings = JSON.stringify({ roles: ["reader"], modules: {}, inputs: {}, groups: { scan: { mode: "solo", inputs: {}, result: "job", tasks: { job: { role: "reader", description: "scan", acceptance: ["done"], dependencies: [], resources: [], attempts: 1, output: "bool" } } } }, questions: {}, artifacts: { audit: "audit.txt" }, checks: { suite: { entry: "check.mjs", args: [], cwd: ".", timeout: 1, artifacts: ["audit"] } } });
const limits = '{ steps: 8, parallel: 1, attempts: 4, seconds: 60 }';
const source = `const inspect = stage("scanOnce", "solo", "scan", {});\nexport default workflow(${limits}, [inspect], ["suite"]);`;

describe("declarative workflow authoring", () => {
  it("compiles to the existing preview and adapts envelopes", async () => {
    const expected = { v: 1, limits: { steps: 8, parallel: 1, attempts: 4, seconds: 60 }, body: [{ id: "scanOnce", op: "stage", mode: "solo", group: "scan", args: {} }], final: ["suite"] };
    const result = compileTypedWorkflow(source, bindings);
    expect(result.preview.program).toEqual(expected);
    expect(result.locations["$.body[0].group"].start.line).toBe(1);
    const adapted = await prepareAuthoringEnvelope(JSON.stringify({ format: "typescript", objectId: "x", targetId: "y", objective: "z", source: { kind: "session" }, program: source, bindings }));
    expect(JSON.parse(JSON.parse(adapted.raw).program)).toEqual(expected);
    expect(sourceDraftStatus(adapted.draft!, source).status).toBe("unchanged");
    expect(sourceDraftStatus(adapted.draft!, source + " ").status).toBe("changed");
    expect(sourceDraftStatus(adapted.draft!).status).toBe("missing");
    const json = JSON.stringify({ program: JSON.stringify(expected), bindings });
    expect((await prepareAuthoringEnvelope(json)).raw).toBe(json);
  });
  it("portable7 locates out-of-scope references, excessive depth, budget and syntax errors", () => {
    const step = (id: string) => `stage("${id}", "solo", "scan", {})`;
    const branch = (id: string, test: string, child: string) => `conditional("${id}", ref("${test}"), [${child}], [${step(id + "Else")}])`;
    const compile = (body: string) => compileTypedWorkflow(`export default workflow(${limits}, [\n  ${body}\n], ["suite"]);`, bindings);
    const scoped = [step("flag"), branch("first", "flag", step("inside")), branch("next", "inside", step("last"))];
    expect(() => compile(scoped.join(", "))).toThrow(/^2:\d+: .*unknown reference inside/);
    let nested = step("leaf");
    for (let i = 0; i < 8; i++) nested = branch(`branch${i}`, "flag", nested);
    expect(() => compile(`${step("flag")}, ${nested}`)).toThrow(/^2:\d+: .*depth 8/);
    expect(() => compile(Array.from({ length: 4 }, (_, i) => step(`job${i}`)).join(", "))).toThrow(/^3:\d+: .*budget exceeded/);
    expect(() => compile(")")).toThrow(/^2:3:/);
  });
  it("portable7 never executes file or network calls", () => {
    const write = vi.fn();
    const fetch = vi.fn();
    vi.stubGlobal("writeFileSync", write);
    vi.stubGlobal("fetch", fetch);
    try {
      for (const call of ['globalThis.writeFileSync("marker", "unexpected")', 'fetch("https://invalid.invalid")']) {
        expect(() => compileTypedWorkflow(`export default workflow(${limits}, [\n  ${call}], ["suite"]);`, bindings)).toThrow(/^2:3: unsupported/);
      }
      expect(write).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });
  it("gap6 reports an overlong list at its source location", () => {
    const tooMany = `export default workflow(${limits}, [${Array(33).fill('stage("x", "solo", "scan", {})').join(",")}], ["suite"]);`;
    expect(() => compileTypedWorkflow(tooMany, bindings)).toThrow(/1:\d+: list exceeds 32/);
  });
  it("gap6 rejects a side-effecting call without invoking it", () => {
    const spy = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("executed"); });
    try {
      expect(() => compileTypedWorkflow(`export default workflow(${limits}, [process.exit()], ["suite"]);`, bindings)).toThrow(/1:\d+: unsupported expression or call/);
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
  it("gap6 keeps the compiled candidate unchanged after source edits and deletion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-typed-"));
    const path = join(dir, "workflow.ts");
    try {
      writeFileSync(path, source);
      const adapted = await prepareAuthoringEnvelope(JSON.stringify({ format: "typescript", objectId: "x", targetId: "y", objective: "z", source: { kind: "session" }, program: readFileSync(path, "utf8"), bindings }));
      const original = readCandidate(adapted.raw, "session");
      writeFileSync(path, source.replace('"scanOnce"', '"other"'));
      expect(sourceDraftStatus(adapted.draft!, readFileSync(path, "utf8")).status).toBe("changed");
      expect(readCandidate(adapted.raw, "session").preview.program).toEqual(original.preview.program);
      rmSync(path);
      expect(sourceDraftStatus(adapted.draft!).status).toBe("missing");
      expect(readCandidate(adapted.raw, "session").preview.program).toEqual(original.preview.program);
      expect(Object.isFrozen(original.preview.program)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("gap6 exposes typed references and reports incompatible argument locations", () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-types-"));
    try {
      const declaration = resolve("src/forge/workflows/dynamic/typed-authoring.ts").replace(/\\/g, "/");
      const fixture = join(dir, "fixture.ts");
      writeFileSync(fixture, `import { ref, conditional } from ${JSON.stringify(declaration)};\nconditional("ok", ref<boolean>("flag"), [], []);\nconditional("bad", ref<string>("name"), [], []);\n`);
      let output = "";
      try {
        execFileSync(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--ignoreConfig", "--noEmit", "--skipLibCheck", "--module", "nodenext", "--moduleResolution", "nodenext", fixture], { encoding: "utf8", stdio: "pipe" });
      } catch (error: any) { output = String(error.stdout); }
      expect(output).toMatch(/fixture\.ts\(3,\d+\): error TS2345/);
      expect(output).not.toMatch(/fixture\.ts\(2,\d+\): error/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("scopes check results to each instance without renaming external bindings", () => {
    const text = `const run = fragment([check("suite", "suite"), localCheckResult("result", "suite", 7), ask("proceed", "proceed"), gitStatus("docs", "docs", 5)]);
export default workflow({ steps: 12, parallel: 1, attempts: 10, seconds: 60 }, [...instance("one", run), ...instance("two", run)], ["suite"]);`;
    const external = { ...JSON.parse(bindings), questions: { proceed: { prompt: "continue?", answer: "bool" } }, modules: { docs: ["docs"] } };
    const { preview } = compileTypedWorkflow(text, JSON.stringify(external));
    expect(preview.program.body).toEqual(["one", "two"].flatMap(prefix => [
      { id: `${prefix}_suite`, op: "check", ref: "suite" },
      { id: `${prefix}_result`, op: "local.checkResult", ref: `${prefix}_suite`, equalsExit: 7 },
      { id: `${prefix}_proceed`, op: "ask", ref: "proceed" },
      { id: `${prefix}_docs`, op: "git.status", module: "docs", max: 5 },
    ]));
  });
  it("renames repeated fragments deterministically", () => {
    const text = `const f = fragment([stage("scanOnce", "solo", "scan", {})]);\nexport default workflow(${limits}, [...instance("one", f), ...instance("two", f)], ["suite"]);`;
    const first = compileTypedWorkflow(text, bindings);
    expect(first.preview.program.body.map(s => s.id)).toEqual(["one_scanOnce", "two_scanOnce"]);
    expect(compileTypedWorkflow(text, bindings).program).toBe(first.program);
  });
  it.each([`import x from "node:fs"; ${source}`, `const x = fetch("https://invalid"); ${source}`, `const x = x; export default x;`, `export default workflow(${limits}, [process.exit()], ["suite"]);`, `export default workflow(${limits}, [stage("x", "solo", "missing", {})], ["suite"]);`])("rejects unsupported input without evaluating it", bad => {
    expect(() => compileTypedWorkflow(bad, bindings)).toThrow(/\d+:\d+:/);
  });
});
