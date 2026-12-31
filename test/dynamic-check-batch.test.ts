import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freezeChecks } from "../src/forge/workflows/dynamic/check.js";
import type { Bindings } from "../src/forge/workflows/dynamic/data.js";

const counts = vi.hoisted(() => ({ runtimeOpens: 0 }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, openSync: (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === process.execPath) counts.runtimeOpens++;
    return fs.openSync(...args);
  } };
});

it("reads the runtime once per batch and rechecks entries on the next boundary", () => {
  const root = mkdtempSync(join(tmpdir(), "dynamic-check-batch-"));
  try {
    writeFileSync(join(root, "gate.mjs"), "process.exitCode = 0;");
    const gate = { entry: "gate.mjs", cwd: ".", args: [], artifacts: [], timeout: 5 };
    const bindings: Bindings = { roles: [], groups: {}, modules: {}, questions: {}, inputs: {}, artifacts: {},
      checks: { first: gate, second: gate } };
    counts.runtimeOpens = 0;
    const first = freezeChecks(root, bindings, ["first", "second"]);
    expect(counts.runtimeOpens).toBe(1);
    expect(first.first.runtime).toBe(first.second.runtime);
    writeFileSync(join(root, "gate.mjs"), "process.exitCode = 1;");
    const second = freezeChecks(root, bindings, ["first", "second"]);
    expect(counts.runtimeOpens).toBe(2);
    expect(second.first.entry.digest).not.toBe(first.first.entry.digest);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
