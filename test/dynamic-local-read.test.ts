import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateLocal, preflightLocal } from "../src/forge/workflows/dynamic/local-read.js";
import type { Bindings, LocalStep, Step } from "../src/forge/workflows/dynamic/data.js";

const bindings = { modules: { docs: ["sample.txt"] } } as Bindings;

describe("Dynamic local Git queries", () => {
  it("reads history without invoking configured worktree filters", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-dynamic-git-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      writeFileSync(join(root, "sample.txt"), "content");
      git("add", "sample.txt");
      git("commit", "-qm", "first");
      git("config", "filter.fixture.clean", "not-a-real-filter");
      const step = { id: "history", op: "git.log", module: "docs", max: 8 } as LocalStep;
      expect(evaluateLocal(root, bindings, step, {})).toEqual({ items: [expect.stringMatching(/first$/)], truncated: false });
      expect(() => evaluateLocal(root, bindings, { ...step, op: "git.status" } as LocalStep, {})).toThrow(/filter/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a complete bounded prefix when Git output exceeds the buffer", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-dynamic-git-large-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    try {
      git("init", "-q");
      for (let i = 0; i < 1400; i++) writeFileSync(join(root, `${String(i).padStart(4, "0")}-${"x".repeat(50)}.txt`), "x");
      const step = { id: "status", op: "git.status", module: "docs", max: 32 } as LocalStep;
      const result = evaluateLocal(root, { modules: { docs: ["."] } } as Bindings, step, {}) as { items: string[]; truncated: boolean };
      expect(result.truncated).toBe(true);
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.items.every(item => item.endsWith(".txt"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("requires a local.read target to exist at preflight", () => {
    const root = mkdtempSync(join(tmpdir(), "forge-dynamic-read-"));
    try {
      const step = { id: "read", op: "local.read", module: "docs", path: "sample.txt", bytes: 100, lines: 5 } as Step;
      expect(() => preflightLocal(root, bindings, [step])).toThrow(/invalid path/);
      writeFileSync(join(root, "sample.txt"), "created");
      expect(() => preflightLocal(root, bindings, [step])).not.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
