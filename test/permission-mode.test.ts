/**
 * permission-mode resolution tests — three scopes, three modes, session-only
 * state and fail-closed global file reads (redesign-permission-modes).
 */
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
  ...(await original<typeof import("@earendil-works/pi-coding-agent")>()),
  getAgentDir: vi.fn(() => agentDir),
}));

import {
  clearSessionPermissionState,
  permissionEpoch,
  invalidateInheritedPermissionEpochs,
  invalidateProjectPermissionEpochs,
  getSessionPermissionOverride,
  hasExplicitSessionApprovalMemory,
  isFullYolo,
  resolvePermission,
  setSessionApprovalMemory,
  setSessionPermissionOverride,
} from "../src/forge/permission-mode.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { saveGlobalPermissionMode } from "../src/forge/permission-settings.js";
import { clearTrustedProjectRoot, setTrustedProjectRoot } from "../src/project-trust.js";

let agentDir: string;
let projectDir: string;
let otherProject: string;
let originalAgentDirEnv: string | undefined;

const globalFile = () => join(agentDir, "forgeharness.json");
const writeGlobal = (value: unknown) => writeFileSync(globalFile(), JSON.stringify(value));

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "pi-pmode-agent-"));
  projectDir = mkdtempSync(join(tmpdir(), "pi-pmode-project-"));
  otherProject = mkdtempSync(join(tmpdir(), "pi-pmode-other-"));
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  clearTrustedProjectRoot();
  clearSessionPermissionState("s1");
  clearSessionPermissionState("s2");
});

afterEach(() => {
  clearSessionPermissionState("s1");
  clearSessionPermissionState("s2");
  clearTrustedProjectRoot();
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(otherProject, { recursive: true, force: true });
});

describe("resolvePermission precedence", () => {
  it("uses built-in standard when no config or session state exists", () => {
    expect(resolvePermission()).toEqual({
      mode: "standard", source: "default", legacy: false, sessionMemory: false,
    });
    expect(resolvePermission({ sessionId: "s1", project: projectDir })).toEqual({
      mode: "standard", source: "default", legacy: false, sessionMemory: false,
    });
  });

  it("resolves session override > trusted project > global default > default", () => {
    const key = canonicalClaimPath(projectDir);
    writeGlobal({
      permission: {
        version: 2,
        global: "readOnly",
        projects: { [key]: { mode: "yolo" } },
      },
    });
    // Untrusted project: project entry is ignored.
    expect(resolvePermission({ project: projectDir })).toEqual({
      mode: "readOnly", source: "global", legacy: false, sessionMemory: false,
    });
    // Explicit trust (read-side trust recorded by the host) enables the project layer.
    setTrustedProjectRoot(projectDir);
    expect(resolvePermission({ project: projectDir })).toEqual({
      mode: "yolo", source: "project", legacy: false, sessionMemory: false,
    });
    // Another untrusted project falls back to the global default.
    expect(resolvePermission({ project: otherProject })).toEqual({
      mode: "readOnly", source: "global", legacy: false, sessionMemory: false,
    });
    // Session overrides everything and never leaks to another session.
    setSessionPermissionOverride("s1", "standard");
    expect(resolvePermission({ sessionId: "s1", project: projectDir })).toEqual({
      mode: "standard", source: "session", legacy: false, sessionMemory: false,
    });
    expect(resolvePermission({ sessionId: "s2", project: projectDir })).toEqual({
      mode: "yolo", source: "project", legacy: false, sessionMemory: false,
    });
    setSessionPermissionOverride("s1", undefined);
    expect(resolvePermission({ sessionId: "s1", project: projectDir }).source).toBe("project");
  });

  it("canonicalizes project keys and ignores malformed project entries", () => {
    const key = canonicalClaimPath(projectDir);
    writeGlobal({
      permission: {
        version: 2,
        global: "standard",
        projects: {
          [key]: { mode: "readOnly" },
          [canonicalClaimPath(otherProject)]: { mode: "bogus" },
          "": { mode: "yolo" },
        },
      },
    });
    setTrustedProjectRoot(projectDir);
    expect(resolvePermission({ project: projectDir })).toMatchObject({ mode: "readOnly", source: "project" });
    expect(resolvePermission({ project: otherProject, projectTrusted: true })).toMatchObject({
      mode: "standard", source: "project",
    });
  });

  it("keeps legacy values at their old scope and lets the v2 section supersede them", () => {
    writeGlobal({ permissionMode: "session" });
    expect(resolvePermission()).toEqual({
      mode: "standard", source: "global", legacy: true, sessionMemory: true,
    });
    writeGlobal({ permissionMode: "readOnly" });
    expect(resolvePermission()).toEqual({
      mode: "readOnly", source: "global", legacy: true, sessionMemory: false,
    });
    writeGlobal({ permissionMode: "yolo" });
    expect(resolvePermission()).toEqual({
      mode: "yolo", source: "global", legacy: true, sessionMemory: false,
    });
    expect(isFullYolo(resolvePermission())).toBe(false);

    writeGlobal({ permissionMode: "yolo", permission: { version: 2, global: "yolo" } });
    expect(resolvePermission()).toEqual({
      mode: "yolo", source: "global", legacy: false, sessionMemory: false,
    });
    expect(isFullYolo(resolvePermission())).toBe(true);
  });

  it("fails closed on invalid explicit project modes rather than inheriting global YOLO", () => {
    const key = canonicalClaimPath(projectDir);
    writeGlobal({ permission: { version: 2, global: "yolo", projects: { [key]: { mode: "bogus" } } } });
    setTrustedProjectRoot(projectDir);
    expect(resolvePermission({ sessionId: "s1", project: projectDir })).toEqual({
      mode: "standard", source: "project", legacy: false, sessionMemory: false,
    });
  });

  it("does not revive a stale narrow grant when a new section is malformed", () => {
    for (const permission of [{ version: 1, global: "yolo" }, { global: "yolo" }, null, false]) {
      writeGlobal({ permissionMode: "readOnly", permission });
      expect(resolvePermission()).toMatchObject({ mode: "standard", legacy: false });
    }
    writeGlobal({ permission: { version: 2 } });
    expect(resolvePermission()).toEqual({
      mode: "standard", source: "default", legacy: false, sessionMemory: false,
    });
  });
});

describe("session-only state", () => {
  it("revokes queued decisions on mode round trips, inherited edits and teardown", () => {
    const inherited = permissionEpoch("s1", projectDir);
    setSessionPermissionOverride("s2", "yolo");
    const pinned = permissionEpoch("s2");
    invalidateInheritedPermissionEpochs();
    expect(permissionEpoch("s1", projectDir)).not.toBe(inherited);
    expect(permissionEpoch("s2")).toBe(pinned);
    setSessionPermissionOverride("s2", "standard");
    setSessionPermissionOverride("s2", "yolo");
    expect(permissionEpoch("s2")).not.toBe(pinned);
    const current = permissionEpoch("s2");
    clearSessionPermissionState("s2");
    expect(permissionEpoch("s2")).not.toBe(current);
  });

  it("keeps unrelated language and other root trust edits out of the permission epoch", () => {
    const permission = { version: 2, global: "readOnly" };
    writeGlobal({ permission });
    const epoch = permissionEpoch("s1", projectDir, true);
    writeGlobal({ permission, language: "zh" });
    expect(permissionEpoch("s1", projectDir, true)).toBe(epoch);
    writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [otherProject]: true }));
    expect(permissionEpoch("s1", projectDir, true)).toBe(epoch);
  });

  it("revokes an epoch after an external permission-file rewrite and restore", () => {
    writeGlobal({ permission: { version: 2, global: "yolo" } });
    const captured = permissionEpoch("s1", projectDir, false);
    const replaceGlobal = (value: unknown, suffix: string) => {
      const replacement = join(agentDir, `forgeharness-${suffix}.json`);
      writeFileSync(replacement, JSON.stringify(value));
      rmSync(globalFile());
      renameSync(replacement, globalFile());
    };

    // Simulate another Pi process changing and restoring the persisted mode;
    // no in-process save helper or invalidation hook is called.
    replaceGlobal({ permission: { version: 2, global: "standard" } }, "changed");
    replaceGlobal({ permission: { version: 2, global: "yolo" } }, "restored");

    expect(permissionEpoch("s1", projectDir, false)).not.toBe(captured);
  });

  it("preserves a project-pinned epoch after an external rewrite to another project's permission", () => {
    const pinnedProjectKey = canonicalClaimPath(projectDir);
    const otherProjectKey = canonicalClaimPath(otherProject);
    setTrustedProjectRoot(projectDir);
    writeGlobal({
      permission: { version: 2, global: "standard", projects: { [pinnedProjectKey]: { mode: "yolo" } } },
    });
    const captured = permissionEpoch("s1", projectDir, true);
    const replacement = join(agentDir, "forgeharness-external.json");
    writeFileSync(replacement, JSON.stringify({
      permission: {
        version: 2,
        global: "standard",
        projects: {
          [pinnedProjectKey]: { mode: "yolo" },
          [otherProjectKey]: { mode: "readOnly" },
        },
      },
    }));
    rmSync(globalFile());
    renameSync(replacement, globalFile());

    expect(permissionEpoch("s1", projectDir, true)).toBe(captured);
  });

  it("does not let a local write mask an unobserved external permission change", () => {
    writeGlobal({ permission: { version: 2, global: "standard" } });
    const captured = permissionEpoch("s1", projectDir, false);
    writeGlobal({ permission: { version: 2, global: "yolo" } });

    // The local writer starts from the newer external file. Its invalidation
    // must not bless a session that last observed the earlier preimage.
    expect(saveGlobalPermissionMode("readOnly")).toBe(true);
    expect(permissionEpoch("s1", projectDir, false)).not.toBe(captured);
  });

  it("scopes project epoch invalidation to affected project and inherited sessions", () => {
    const first = permissionEpoch("s1", projectDir);
    const second = permissionEpoch("s2", otherProject);
    invalidateProjectPermissionEpochs(projectDir);
    expect(permissionEpoch("s1", projectDir)).not.toBe(first);
    expect(permissionEpoch("s2", otherProject)).toBe(second);

    setSessionPermissionOverride("s2", "yolo");
    const pinned = permissionEpoch("s2", otherProject);
    invalidateProjectPermissionEpochs(otherProject);
    expect(permissionEpoch("s2", otherProject)).toBe(pinned);
  });

  it("keeps overrides and the memory toggle in memory per session and clears on teardown", () => {
    expect(hasExplicitSessionApprovalMemory("s1")).toBe(false);
    setSessionPermissionOverride("s1", "yolo");
    setSessionApprovalMemory("s1", true);
    expect(getSessionPermissionOverride("s1")).toBe("yolo");
    expect(hasExplicitSessionApprovalMemory("s1")).toBe(true);
    expect(resolvePermission({ sessionId: "s1" })).toMatchObject({
      mode: "yolo", source: "session", sessionMemory: true,
    });
    expect(resolvePermission({ sessionId: "s2" })).toMatchObject({
      mode: "standard", source: "default", sessionMemory: false,
    });
    expect(hasExplicitSessionApprovalMemory("s2")).toBe(false);

    // A new session never inherits the old session's override or memory.
    expect(getSessionPermissionOverride("s2")).toBeUndefined();
    clearSessionPermissionState("s1");
    expect(getSessionPermissionOverride("s1")).toBeUndefined();
    expect(hasExplicitSessionApprovalMemory("s1")).toBe(false);
    expect(resolvePermission({ sessionId: "s1" })).toEqual({
      mode: "standard", source: "default", legacy: false, sessionMemory: false,
    });
  });

  it("lets an explicit memory toggle override the legacy session default and survives mode changes", () => {
    writeGlobal({ permissionMode: "session" });
    expect(resolvePermission({ sessionId: "s1" }).sessionMemory).toBe(true);
    setSessionApprovalMemory("s1", false);
    expect(resolvePermission({ sessionId: "s1" }).sessionMemory).toBe(false);
    setSessionApprovalMemory("s1", true);
    // An explicit session mode override keeps the memory toggle.
    setSessionPermissionOverride("s1", "readOnly");
    expect(resolvePermission({ sessionId: "s1" })).toMatchObject({
      mode: "readOnly", source: "session", legacy: false, sessionMemory: true,
    });
  });

  it("ignores invalid values and empty session ids", () => {
    setSessionPermissionOverride("s1", "bogus" as any);
    setSessionPermissionOverride("", "yolo");
    setSessionApprovalMemory("", true);
    expect(getSessionPermissionOverride("s1")).toBeUndefined();
    expect(getSessionPermissionOverride("")).toBeUndefined();
    expect(hasExplicitSessionApprovalMemory("")).toBe(false);
  });
});

describe("fail-closed global file reads", () => {
  it("treats missing, corrupt, directory and oversized files as unconfigured", () => {
    expect(resolvePermission().mode).toBe("standard");

    writeFileSync(globalFile(), "{broken");
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });

    rmSync(globalFile());
    mkdirSync(globalFile());
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
    rmSync(globalFile(), { recursive: true, force: true });

    writeFileSync(globalFile(), Buffer.alloc(1_048_577, 0x20));
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
  });

  it("refuses a hardlinked global settings file", () => {
    writeGlobal({ permission: { version: 2, global: "yolo" } });
    expect(resolvePermission().mode).toBe("yolo");
    linkSync(globalFile(), join(agentDir, "second-link.json"));
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
  });

  it("accepts a UTF-8 BOM JSON global file", () => {
    writeFileSync(
      globalFile(),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify({ permission: { version: 2, global: "readOnly" } }), "utf8"),
      ]),
    );
    expect(resolvePermission()).toMatchObject({ mode: "readOnly", source: "global", legacy: false });
  });
});
