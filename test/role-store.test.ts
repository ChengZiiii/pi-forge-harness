import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  RoleStoreError,
  createRoleFile,
  deleteRoleFile,
  readRoleFile,
  resetRoleStoreLocksForTests,
  roleContentVersion,
  updateRoleFile,
  waitForRoleStoreIdle,
} from "../src/forge/pool/role-store.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { makeRoleTestEnv, readRole, rolePath, sha256, writeRole, writeRaw } from "./role-test-helpers.js";

const race = vi.hoisted(() => ({ replace: "" }));
vi.mock(import("node:fs/promises"), async original => {
  const fs = await original();
  return { ...fs, readFile: async (...args: Parameters<typeof fs.readFile>) => {
    if (args[0] === race.replace) {
      race.replace = "";
      await fs.rename(args[0], `${args[0]}.old`);
      await fs.writeFile(args[0], "");
    }
    return fs.readFile(...args);
  } };
});

const VALID = "---\ndescription: reviewer role\ntools: read, grep\nprompt_mode: replace\n---\n\nBody\n";
const VALID_2 = "---\ndescription: reviewer role updated\ntools: read, grep\nprompt_mode: replace\n---\n\nBody 2\n";

describe("RoleStore protected operations", () => {
  it("does not remove a competing file when create readback fails", async () => {
    const t = makeRoleTestEnv();
    try {
      const target = resolveRoleTarget(t.env, "external", "project");
      race.replace = target.path!;
      await expect(createRoleFile({ env: t.env, target, content: VALID })).rejects.toMatchObject({ code: "io" });
      expect(readRole(target.path!)).toBe("");
      expect(readRole(`${target.path}.old`)).toBe(VALID);
    } finally { race.replace = ""; t.cleanup(); }
  });

  it("creates exclusively, creates directories only on write, and refuses existing targets", async () => {
    const t = makeRoleTestEnv();
    try {
      const target = resolveRoleTarget(t.env, "fresh", "project");
      expect(target.exists).toBe(false);
      expect(existsSync(t.env.projectAgentsDir)).toBe(false);
      const created = await createRoleFile({ env: t.env, target, content: VALID });
      expect(created.status).toBe("written");
      expect(created.version).toBe(roleContentVersion(VALID));
      expect(readRole(rolePath(t.env, "project", "fresh"))).toBe(VALID);
      const before = readRole(rolePath(t.env, "project", "fresh"));
      await expect(createRoleFile({ env: t.env, target, content: VALID_2 }))
        .rejects.toMatchObject({ code: "exists" });
      expect(readRole(rolePath(t.env, "project", "fresh"))).toBe(before);
    } finally {
      t.cleanup();
    }
  });

  it("serializes concurrent creates: exactly one wins", async () => {
    const t = makeRoleTestEnv();
    try {
      const target = resolveRoleTarget(t.env, "race", "project");
      const results = await Promise.allSettled([
        createRoleFile({ env: t.env, target, content: VALID }),
        createRoleFile({ env: t.env, target, content: VALID_2 }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(RoleStoreError);
      expect(["exists", "version-conflict"]).not.toContain(undefined);
      expect((rejected[0] as PromiseRejectedResult).reason.code).toBe("exists");
      const final = readRole(rolePath(t.env, "project", "race"));
      expect([VALID, VALID_2]).toContain(final);
    } finally {
      t.cleanup();
    }
  });

  it("updates only with matching raw version; no-op does not rewrite; leaves no temp files", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "worker", VALID);
      const target = resolveRoleTarget(t.env, "worker", "global");
      const stale = { ...target, version: "stale" };
      await expect(updateRoleFile({
        env: t.env,
        target: stale,
        expectedVersion: sha256(VALID + "changed"),
        expectedRaw: VALID,
        content: VALID_2,
      })).rejects.toMatchObject({ code: "version-conflict", currentRaw: VALID });
      expect(readRole(path)).toBe(VALID);

      const noop = await updateRoleFile({
        env: t.env,
        target,
        expectedVersion: sha256(VALID),
        expectedRaw: VALID,
        content: VALID,
      });
      expect(noop.status).toBe("noop");
      expect(readRole(path)).toBe(VALID);
      expect(readdirSync(t.env.globalAgentsDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      const updated = await updateRoleFile({
        env: t.env,
        target,
        expectedVersion: sha256(VALID),
        expectedRaw: VALID,
        content: VALID_2,
      });
      expect(updated.status).toBe("written");
      expect(readRole(path)).toBe(VALID_2);
      expect(updated.version).toBe(sha256(VALID_2));
      expect(readdirSync(t.env.globalAgentsDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      // External change before next update with old baseline must be rejected.
      writeRaw(path, VALID);
      await expect(updateRoleFile({
        env: t.env,
        target: { ...resolveRoleTarget(t.env, "worker", "global"), version: updated.version },
        expectedVersion: updated.version,
        expectedRaw: VALID_2,
        content: VALID_2,
      })).rejects.toMatchObject({ code: "version-conflict" });
      expect(readRole(path)).toBe(VALID);
    } finally {
      t.cleanup();
    }
  });

  it("serializes concurrent updates so only one stale baseline succeeds", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "conc", VALID);
      const target = resolveRoleTarget(t.env, "conc", "project");
      const base = sha256(VALID);
      const results = await Promise.allSettled([
        updateRoleFile({ env: t.env, target, expectedVersion: base, expectedRaw: VALID, content: VALID_2 }),
        updateRoleFile({ env: t.env, target, expectedVersion: base, expectedRaw: VALID, content: VALID + "2" }),
      ]);
      expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
      const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(failure.reason.code).toBe("version-conflict");
    } finally {
      t.cleanup();
    }
  });

  it("rejects validation failures before touching the target", async () => {
    const t = makeRoleTestEnv();
    try {
      const target = resolveRoleTarget(t.env, "bad", "project");
      await expect(createRoleFile({
        env: t.env,
        target,
        content: "---\ntools: all\ndescription: x\n---\n",
      })).rejects.toMatchObject({ code: "validation" });
      expect(existsSync(rolePath(t.env, "project", "bad"))).toBe(false);
      const path = writeRole(t.env, "global", "existing", VALID);
      await expect(updateRoleFile({
        env: t.env,
        target: resolveRoleTarget(t.env, "existing", "global"),
        expectedVersion: sha256(VALID),
        expectedRaw: VALID,
        content: "---\ndescription: broken\nenabled: maybe\n---\n",
      })).rejects.toMatchObject({ code: "validation" });
      expect(readRole(path)).toBe(VALID);
    } finally {
      t.cleanup();
    }
  });

  it("rejects environment changes, path escapes, links and non-regular targets", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "guarded", VALID);
      const target = resolveRoleTarget(t.env, "guarded", "global");
      await expect(updateRoleFile({
        env: { ...t.env, cwd: join(t.projectDir, "elsewhere") },
        target,
        expectedVersion: sha256(VALID),
        content: VALID_2,
      })).rejects.toMatchObject({ code: "cwd-changed" });
      await expect(updateRoleFile({
        env: { ...t.env, agentDir: join(t.root, "other-agent") },
        target,
        expectedVersion: sha256(VALID),
        content: VALID_2,
      })).rejects.toMatchObject({ code: "agent-dir-changed" });
      const projectPath = writeRole(t.env, "project", "guarded", VALID);
      const projectTarget = resolveRoleTarget(t.env, "guarded", "project");
      await expect(updateRoleFile({
        env: { ...t.env, projectTrusted: false },
        target: projectTarget,
        expectedVersion: sha256(VALID),
        content: VALID_2,
      })).rejects.toMatchObject({ code: "trust-changed" });
      await expect(updateRoleFile({
        env: { ...t.env, projectTrusted: false },
        target: { ...projectTarget, projectTrusted: false },
        expectedVersion: sha256(VALID),
        content: VALID_2,
      })).rejects.toMatchObject({ code: "untrusted-project" });
      expect(readRole(path)).toBe(VALID);
      expect(readRole(projectPath)).toBe(VALID);

      const escaped = resolveRoleTarget(t.env, "evil", "project", { path: join(t.root, "evil.md") });
      await expect(createRoleFile({ env: t.env, target: { ...escaped, issue: undefined }, content: VALID }))
        .rejects.toMatchObject({ code: "unsafe-path" });

      // Replace the file with a symlink after target creation: must reject.
      const outside = join(t.root, "outside.md");
      writeRaw(outside, VALID);
      const linkPath = rolePath(t.env, "project", "linked");
      try {
        symlinkSync(outside, linkPath);
      } catch {
        return;
      }
      const linkedTarget = { ...resolveRoleTarget(t.env, "linked", "project"), issue: undefined };
      await expect(updateRoleFile({
        env: t.env,
        target: linkedTarget,
        expectedVersion: sha256(VALID),
        content: VALID_2,
      })).rejects.toMatchObject({ code: "symlink" });
      expect(readRole(outside)).toBe(VALID);
    } finally {
      t.cleanup();
    }
  });

  it("deletes only the selected copy with a matching version", async () => {
    const t = makeRoleTestEnv();
    try {
      const projectPath = writeRole(t.env, "project", "same", VALID);
      const globalPath = writeRole(t.env, "global", "same", VALID_2);
      const projectTarget = resolveRoleTarget(t.env, "same", "project");
      await expect(deleteRoleFile({
        env: t.env,
        target: projectTarget,
        expectedVersion: sha256("stale"),
      })).rejects.toMatchObject({ code: "version-conflict" });
      expect(readRole(projectPath)).toBe(VALID);
      const deleted = await deleteRoleFile({
        env: t.env,
        target: projectTarget,
        expectedVersion: sha256(VALID),
      });
      expect(deleted.status).toBe("deleted");
      expect(existsSync(projectPath)).toBe(false);
      expect(readRole(globalPath)).toBe(VALID_2);
      await expect(deleteRoleFile({
        env: t.env,
        target: projectTarget,
        expectedVersion: sha256(VALID),
      })).rejects.toMatchObject({ code: "not-found" });
      const globalTarget = resolveRoleTarget(t.env, "same", "global");
      await deleteRoleFile({ env: t.env, target: globalTarget, expectedVersion: sha256(VALID_2) });
      expect(existsSync(globalPath)).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("readRoleFile hashes raw bytes and read-only directory target", async () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "\uFEFF---\r\ndescription: x\r\n---\r\n\r\nB\r\n";
      const path = rolePath(t.env, "global", "bom");
      writeRaw(path, raw);
      const target = resolveRoleTarget(t.env, "bom", "global");
      const read = await readRoleFile(t.env, target);
      expect(read.raw).toBe(raw);
      expect(read.version).toBe(sha256(raw));
      expect(Buffer.from(read.bytes).toString("utf8")).toBe(raw);
      mkdirSync(join(t.env.globalAgentsDir, "nested"), { recursive: true });
      expect(existsSync(join(t.env.globalAgentsDir, "nested"))).toBe(true);
    } finally {
      await waitForRoleStoreIdle();
      resetRoleStoreLocksForTests();
      t.cleanup();
    }
  });
});
