import { describe, expect, it } from "vitest";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  findBuiltinRole,
  isPathWithin,
  listRoleTargets,
  normalizePathForCompare,
  resolveRoleEnvironment,
  resolveRoleTarget,
  roleFilePath,
  roleTargetKey,
} from "../src/forge/pool/role-target.js";
import { makeRoleTestEnv, rolePath, sha256, writeRole } from "./role-test-helpers.js";

describe("role-target identity", () => {
  it("builds env from host ctx cwd and explicit agent dir, not process.cwd", () => {
    const t = makeRoleTestEnv();
    try {
      const hostCwd = t.projectDir;
      const ctx = { cwd: hostCwd, isProjectTrusted: () => true };
      const env = resolveRoleEnvironment(ctx, { agentDir: t.agentDir });
      expect(env.cwd).toBe(hostCwd);
      expect(env.projectAgentsDir).toBe(join(hostCwd, ".pi", "agents"));
      expect(env.globalAgentsDir).toBe(join(t.agentDir, "agents"));
      expect(env.projectTrusted).toBe(true);
      expect(env.cwd).not.toBe(process.cwd());
    } finally {
      t.cleanup();
    }
  });

  it("separates project and global same-name copies and preserves selected path", () => {
    const t = makeRoleTestEnv();
    try {
      const projectRaw = "---\ndescription: project copy\nenabled: true\n---\n\nP\n";
      const globalRaw = "---\ndescription: global copy\nenabled: false\n---\n\nG\n";
      const projectPath = writeRole(t.env, "project", "reviewer", projectRaw);
      const globalPath = writeRole(t.env, "global", "reviewer", globalRaw);
      const project = resolveRoleTarget(t.env, "reviewer", "project");
      const global = resolveRoleTarget(t.env, "reviewer", "global");
      expect(project.key === global.key).toBe(false);
      expect(project.path).toBe(projectPath);
      expect(global.path).toBe(globalPath);
      expect(project.version).toBe(sha256(projectRaw));
      expect(global.version).toBe(sha256(globalRaw));
      expect(project.exists).toBe(true);
      expect(global.exists).toBe(true);
      const listed = listRoleTargets(t.env).filter((target) => target.roleName === "reviewer");
      expect(listed.map((target) => target.scope).sort()).toEqual(["global", "project"]);
      expect(listed.find((target) => target.scope === "global")?.path).toBe(globalPath);
      expect(listed.find((target) => target.scope === "project")?.path).toBe(projectPath);
    } finally {
      t.cleanup();
    }
  });

  it("normalizes Windows case, separators and trailing slashes for identity aliases", () => {
    const a = roleTargetKey("project", "C:\\Users\\TEST\\proj\\.pi\\agents\\A.md");
    const b = roleTargetKey("project", "c:/users/test/proj/.pi/agents/a.md/");
    if (process.platform === "win32") {
      expect(a).toBe(b);
      expect(normalizePathForCompare("C:\\Foo\\Bar\\")).toBe(normalizePathForCompare("c:/foo/bar"));
    } else {
      expect(a).not.toBe(b);
    }
    expect(isPathWithin("/tmp/root", "/tmp/root/agents/a.md")).toBe(true);
    expect(isPathWithin("/tmp/root", "/tmp/root2/a.md")).toBe(false);
    expect(isPathWithin("/tmp/root", "/tmp/root/../evil.md")).toBe(false);
  });

  it("rejects untrusted project content and excludes it from listing", () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "hidden", "---\ndescription: secret project\n---\n\nSECRET\n");
      const untrusted = { ...t.env, projectTrusted: false };
      const target = resolveRoleTarget(untrusted, "hidden", "project");
      expect(target.exists).toBe(false);
      expect(target.version).toBeUndefined();
      expect(target.issue).toMatch(/not trusted/i);
      expect(listRoleTargets(untrusted).some((entry) => entry.roleName === "hidden")).toBe(false);
      // Global role files remain visible when project is untrusted.
      writeRole(t.env, "global", "visible", "---\ndescription: global\n---\n\nG\n");
      expect(listRoleTargets(untrusted).some((entry) => entry.roleName === "visible")).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("detects path escapes, non-regular files, and links", () => {
    const t = makeRoleTestEnv();
    try {
      const outside = join(t.root, "outside.md");
      const escaped = resolveRoleTarget(t.env, "evil", "project", { path: outside });
      expect(escaped.issue).toMatch(/escapes/i);
      mkdirSync(rolePath(t.env, "project", "dir"), { recursive: true });
      const notFile = resolveRoleTarget(t.env, "dir", "project");
      expect(notFile.issue).toMatch(/not a regular file/i);
      // Junction/symlink inside the role directory must be rejected, not followed.
      const linkDir = rolePath(t.env, "project", "link");
      try {
        symlinkSync(t.projectDir, linkDir, process.platform === "win32" ? "junction" : "dir");
      } catch {
        // Windows without junction privilege: still verify nonexistent case.
        return;
      }
      const linked = resolveRoleTarget(t.env, "link", "project");
      expect(linked.issue).toMatch(/symbolic link|junction/i);
    } finally {
      t.cleanup();
    }
  });

  it("returns builtin identity and missing-builtin diagnostics", () => {
    const t = makeRoleTestEnv();
    try {
      const builtin = resolveRoleTarget(t.env, "general-purpose", "builtin");
      expect(builtin.exists).toBe(true);
      expect(builtin.scope).toBe("builtin");
      expect(builtin.key).toBe("builtin:general-purpose");
      expect(builtin.builtinConfig?.description).toContain("General-purpose");
      expect(findBuiltinRole("general-purpose")?.name).toBe("general-purpose");
      const missing = resolveRoleTarget(t.env, "no-such-role", "builtin");
      expect(missing.exists).toBe(false);
      expect(missing.issue).toMatch(/not found/i);
      expect(roleFilePath(t.env, "global", "x")).toBe(join(t.env.globalAgentsDir, "x.md"));
    } finally {
      t.cleanup();
    }
  });
});
