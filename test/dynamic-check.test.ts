import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkValue, freezeCheck, runFrozenCheck } from "../src/forge/workflows/dynamic/check.js";
import type { Bindings } from "../src/forge/workflows/dynamic/data.js";
let root: string, bindings: Bindings;
const gate = { trustedCheckRoot: () => root, remainingMs: () => 5000, getActiveTools: () => ["bash"] };
const signal = new AbortController().signal;
const write = (path: string, value: string) => writeFileSync(join(root, path), value);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dynamic-check-"));
  write("gate.mjs", `import {readFileSync} from 'node:fs';
    console.log('PRIVATE_FIXTURE'.repeat(400));
    if (readFileSync(process.argv[2], 'utf8') !== 'pass') process.exitCode = 3;`);
  write("a", "pass"); write("b", "pass"); write("dependency", "v1");
  const gateFor = (id: string) => ({ entry: "gate.mjs", cwd: ".", args: [id], artifacts: [id], timeout: 5 });
  bindings = { roles: [], groups: {}, modules: {}, questions: {}, inputs: {}, artifacts: { a: "a", b: "b" },
    checks: { moduleGate: gateFor("a"), suite: gateFor("b") } };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it.each(["moduleGate", "suite"])("runs read-only validator %s and revalidates its output", async ref => {
  const fixed = freezeCheck(root, bindings, ref);
  const result = await runFrozenCheck(fixed, bindings, "one", signal, gate);
  expect(result).toMatchObject({ code: 0, stopped: true, summary: "[redacted, truncated]" });
  expect(checkValue(fixed, bindings, "one", result, false)).toEqual({ ok: true });
  write(fixed.artifacts[0], "changed");
  expect(() => checkValue(fixed, bindings, "one", result, false)).toThrow();
  const failure = await runFrozenCheck(fixed, bindings, "two", signal, gate);
  expect(failure.code).toBe(3);
  expect(() => checkValue(fixed, bindings, "two", failure, false)).toThrow();
  expect(checkValue(fixed, bindings, "two", failure, true)).toEqual({ ok: false });
});
it.each(["entry", "script", "args", "cwd", "permission", "cancel"])("rejects %s drift before execution", async kind => {
  const fixed = freezeCheck(root, bindings, "suite", ["dependency"]);
  const abort = new AbortController();
  if (kind === "entry") write("gate.mjs", "");
  if (kind === "script") write("dependency", "v2");
  if (kind === "args") bindings.checks.suite.args = ["a"];
  if (kind === "cwd") bindings.checks.suite.cwd = "..";
  if (kind === "cancel") abort.abort();
  await expect(runFrozenCheck(fixed, bindings, "one", abort.signal, { ...gate,
    getActiveTools: () => kind === "permission" ? [] : ["bash"] })).rejects.toThrow();
});
it("does not equate timeout or a later stop with successful exit", async () => {
  write("gate.mjs", "setTimeout(() => {}, 2000)");
  const fixed = freezeCheck(root, bindings, "suite");
  const result = await runFrozenCheck(fixed, bindings, "one", signal, { ...gate, remainingMs: () => 50 });
  expect(result).toMatchObject({ status: "timeout", stopped: false });
  expect(() => checkValue(fixed, bindings, "one", { ...result, stopped: true }, true)).toThrow();
});

it.skipIf(process.platform !== "win32")("preserves PowerShell cmdlet and native exit failures", async () => {
  const { shellSpawn } = await import("../src/forge/tools/proc.js");
  const { spawn } = await import("node:child_process");
  async function run(cmd: string) {
    const child = shellSpawn(spawn, cmd, { cwd: root, shell: { bin: "powershell.exe", family: "ps" } });
    return new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
  }
  expect(await run("Write-Error 'failure'")).toBe(1);
  expect(await run("cmd /c exit 7")).toBe(7);
  expect(await run('cmd /c exit 7; Write-Output "checks finished"')).toBe(7);
  expect(await run("cmd /c exit 0; Write-Error 'failure'")).toBe(1);
  expect(await run("cmd /c exit 7; exit 0")).toBe(0);
  expect(await run("Write-Output 'ok'")).toBe(0);
}, 20000);

it("accepts contained absolute check paths and rejects outside paths", async () => {
  const { runCheck } = await import("../src/forge/tools/run-check.js");
  expect((await runCheck({ kind: "contains", file: join(root, "a"), text: "pass" }, root)).ok).toBe(true);
  if (process.platform === "win32") expect((await runCheck({ kind: "contains", file: join(root, "a"), text: "pass" }, root.toLowerCase())).ok).toBe(true);
  expect((await runCheck({ kind: "contains", file: join(root, "..", "outside"), text: "pass" }, root)).ok).toBe(false);
});

it('rejects ordinary shell success as frozen evidence', async () => {
  const { runCheck } = await import('../src/forge/tools/run-check.js');
  const fixed = freezeCheck(root, bindings, 'suite');
  const ordinary = await runCheck({ kind: 'shell', cmd: 'node --version' }, root, signal);
  expect(ordinary.ok).toBe(true);
  const impostor = { ...ordinary, code: 0, status: 'exit', stopped: true, ref: 'suite', attempt: 'one' };
  expect(() => checkValue(fixed, bindings, 'one', impostor as unknown as Awaited<ReturnType<typeof runFrozenCheck>>, false)).toThrow(/check.evidence/);
});
