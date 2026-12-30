import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConcurrencyPreference, saveConcurrencyPreference, saveGlobalPermissionSection, saveProjectSettingPatch } from "../src/settings.js";

describe("execution preference storage", () => {
  let root: string, user: string, project: string, previous: string | undefined;
  const file = () => join(user, "forgeharness.json");
  const resolve = (projectTrusted = true) => resolveConcurrencyPreference({ cwd: project, kind: "agent", defaultValue: 3, projectTrusted });
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "forge-pref-")); user = join(root, "user"); project = join(root, "project");
    mkdirSync(user); mkdirSync(project); previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = user;
  });
  afterEach(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; rmSync(root, { recursive: true, force: true }); });
  it.each(["agent", "crew", "swarm", "dynamic"] as const)("resolves and clears %s without resurrecting mixed legacy values", kind => {
    const options = { cwd: project, kind, defaultValue: 3, projectTrusted: true };
    const current = () => resolveConcurrencyPreference(options);
    expect(current()).toMatchObject({ value: 3, source: "default" });
    writeFileSync(file(), JSON.stringify({ concurrency: { global: { [kind]: 0 } } }));
    expect(current()).toMatchObject({ value: 3, source: "default" });
    writeFileSync(file(), JSON.stringify({ maxConcurrent: 7, unrelated: 42 }));
    mkdirSync(join(project, ".pi"));
    const shared = join(project, ".pi", "forgeharness.json");
    const original = JSON.stringify({ maxConcurrent: 4, permissionMode: "yolo" });
    writeFileSync(shared, original);
    expect(current()).toMatchObject({ value: 4, source: "project", legacy: true });
    expect(saveConcurrencyPreference({ ...options, scope: "global", value: 3 }).ok).toBe(true);
    expect(saveConcurrencyPreference({ ...options, scope: "project", value: "unlimited" }).ok).toBe(true);
    expect(resolveConcurrencyPreference({ ...options, cwd: project + "/." })).toMatchObject({ value: "unlimited", source: "project" });
    expect(resolveConcurrencyPreference({ ...options, projectTrusted: false })).toMatchObject({ value: 3, source: "global" });
    expect(saveConcurrencyPreference({ ...options, scope: "project" }).ok).toBe(true);
    expect(current()).toMatchObject({ value: 3, source: "global" });
    expect(saveConcurrencyPreference({ ...options, scope: "global" }).ok).toBe(true);
    expect(current()).toMatchObject({ value: 3, source: "default" });
    expect(readFileSync(shared, "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(file(), "utf8")).unrelated).toBe(42);
  });
  it("rejects an in-flight search confirmation when a real file drops approval memory", async () => {
    const { searchPermission, clearSessionGrants } = await import("../src/forge/permission-policy.js");
    const external = join(root, "fixture.txt");
    writeFileSync(external, "fixture");
    writeFileSync(file(), JSON.stringify({ permissionMode: "session" }));
    let prompts = 0;
    const access = searchPermission({ project, sessionId: root, principal: "main", action: "grep", ask: async () => {
      prompts++;
      if (prompts === 1) writeFileSync(file(), JSON.stringify({ permissionMode: "standard" }));
      return true;
    } });
    const request = { action: "external_directory", resources: [external], purpose: "file" };
    try {
      await expect(access.assert(request)).rejects.toThrow(/denied|changed/i);
      await access.assert(request);
      expect(prompts).toBe(2);
    } finally { clearSessionGrants(root); }
  });
  it("distinguishes defaults, legacy, explicit unlimited, and cleared migration", () => {
    expect(resolve()).toMatchObject({ value: 3, source: "default" });
    writeFileSync(file(), JSON.stringify({ maxConcurrent: 7, untouched: { x: 1 } }));
    expect(resolve()).toMatchObject({ value: 7, source: "global", legacy: true });
    expect(saveConcurrencyPreference({ cwd: project, kind: "agent", scope: "global", value: 3 }).ok).toBe(true);
    expect(resolve()).toMatchObject({ value: 3, source: "global", legacy: false, explicit: { global: 3 } });
    expect(saveConcurrencyPreference({ cwd: project, kind: "agent", scope: "project", value: "unlimited", projectTrusted: true }).ok).toBe(true);
    expect(resolve()).toMatchObject({ value: "unlimited", source: "project", inherited: { project: { value: 3, source: "global" } } });
    expect(resolve(false)).toMatchObject({ value: 3, source: "global" });
    expect(saveConcurrencyPreference({ cwd: project, kind: "agent", scope: "global" }).ok).toBe(true);
    expect(saveConcurrencyPreference({ cwd: project, kind: "agent", scope: "project", projectTrusted: true }).ok).toBe(true);
    expect(resolve()).toMatchObject({ value: 3, source: "default", migrated: { global: true, project: true } });
    expect(JSON.parse(readFileSync(file(), "utf8")).untouched).toEqual({ x: 1 });
    expect(saveConcurrencyPreference({ cwd: project, kind: "agent", scope: "project", value: 2, projectTrusted: false }).ok).toBe(false);
    expect(saveConcurrencyPreference({ cwd: project, kind: "agent", scope: "global", value: 0 }).ok).toBe(false);
  });
  it("removes the last project override without reviving a returning legacy file", () => {
    const edit = { cwd: project, scope: "project", projectTrusted: true } as const;
    for (const kind of ["agent", "crew"] as const) {
      expect(saveConcurrencyPreference({ ...edit, kind, value: 5 }).ok).toBe(true);
    }
    expect(saveConcurrencyPreference({ ...edit, kind: "crew" }).ok).toBe(true);
    expect(resolve().value).toBe(5);
    expect(saveConcurrencyPreference({ ...edit, kind: "agent" }).ok).toBe(true);
    expect(JSON.parse(readFileSync(file(), "utf8")).concurrency.projects).toBeUndefined();
    mkdirSync(join(project, ".pi"));
    writeFileSync(join(project, ".pi", "forgeharness.json"), JSON.stringify({ maxConcurrent: 7 }));
    expect(resolve()).toMatchObject({ value: 3, source: "default" });
    expect(resolveConcurrencyPreference({ ...edit, kind: "dynamic", defaultValue: 3 }).value).toBe(7);
  });
  it("keeps JOIN project-only and user choices out of the project file", () => {
    expect(saveConcurrencyPreference({ cwd: project, kind: "crew", scope: "project", value: 8, projectTrusted: true }).ok).toBe(true);
    const before = readFileSync(file(), "utf8");
    expect(saveProjectSettingPatch("coordination", { defaultJoinMode: "smart" }, project, { projectTrusted: true }).ok).toBe(true);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(join(project, ".pi", "forgeharness.json"), "utf8"))).toEqual({ defaultJoinMode: "smart" });
  });
  it("saves permission across the old size boundary while preserving unknown fields", () => {
    for (const size of [1048575, 1048576, 1048577]) {
      const json = JSON.stringify({ marker: "x".repeat(size - 100), maxConcurrent: 2 });
      writeFileSync(file(), json.padEnd(size));
      expect(saveGlobalPermissionSection({ version: 2, global: "readOnly" })).toBe(true);
      const saved = JSON.parse(readFileSync(file(), "utf8"));
      expect(saved.permission.global).toBe("readOnly"); expect(saved.marker.length).toBe(size - 100);
    }
    writeFileSync(file(), "{");
    expect(saveGlobalPermissionSection({ version: 2, global: "yolo" })).toBe(false);
    expect(readFileSync(file(), "utf8")).toBe("{");
  });
});
