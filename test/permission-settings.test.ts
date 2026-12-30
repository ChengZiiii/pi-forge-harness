/**
 * permission-settings tests — three-layer permission resolution, v2 section
 * persistence and the bilingual Settings submenu (redesign-permission-modes).
 *
 * Isolation mirrors test/language-settings.test.ts: PI_CODING_AGENT_DIR points
 * at a per-test temp dir and permission-policy is mocked to observe grant
 * teardown without importing the real grant store.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", () => ({}));
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../src/current-trust.js";
vi.mock("../src/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../src/forge/permission-policy.js", () => ({
  clearSessionGrants: vi.fn(),
  clearSessionApprovals: vi.fn(),
  clearSessionOrdinaryGrants: vi.fn(),
  invalidatePermissionGrants: vi.fn(),
}));

import {
  clearSessionApprovals,
  clearSessionGrants,
  clearSessionOrdinaryGrants,
  invalidatePermissionGrants,
} from "../src/forge/permission-policy.js";
import {
  isPermissionMode,
  resolvePermission,
  saveGlobalPermissionMode,
  saveProjectPermissionMode,
  showPermissionModeMenu,
  type PermissionMode,
} from "../src/forge/permission-settings.js";
import {
  clearSessionPermissionState,
  getSessionPermissionOverride,
  permissionEpoch,
  setSessionApprovalMemory,
  setSessionPermissionOverride,
} from "../src/forge/permission-mode.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import { clearTrustedProjectRoot, setTrustedProjectRoot } from "../src/project-trust.js";
import { loadSettings, saveSettings } from "../src/settings.js";

let globalDirAgentDir: string;
let projectDir: string;
let projectKey: string;
let originalAgentDirEnv: string | undefined;

const globalCanonical = () => join(globalDirAgentDir, "forgeharness.json");
const projectCanonical = () => join(projectDir, ".pi", "forgeharness.json");
const readGlobal = () => JSON.parse(readFileSync(globalCanonical(), "utf8"));

beforeEach(() => {
  globalDirAgentDir = mkdtempSync(join(tmpdir(), "pi-perm-global-"));
  projectDir = mkdtempSync(join(tmpdir(), "pi-perm-project-"));
  projectKey = canonicalClaimPath(projectDir);
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = globalDirAgentDir;
  resetLanguage();
  setLanguage("en");
  clearTrustedProjectRoot();
  clearSessionPermissionState("session-abc");
});

afterEach(() => {
  clearSessionPermissionState("session-abc");
  clearTrustedProjectRoot();
  resetLanguage();
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  vi.clearAllMocks();
  rmSync(globalDirAgentDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function fakeCtx(projectTrusted = true, sessionId: string | null = "session-abc") {
  const selections: Array<string | undefined> = [];
  const select = vi.fn(async () => selections.shift());
  const notify = vi.fn();
  const ctx: any = {
    cwd: projectDir,
    isProjectTrusted: () => projectTrusted,
    sessionManager: sessionId === null ? undefined : { getSessionId: () => sessionId },
    ui: { select, notify },
  };
  return {
    ctx,
    select,
    notify,
    /** Queue the next picker answers (undefined = cancel/back). */
    answer: (...choices: Array<string | undefined>) => selections.push(...choices),
  };
}

const sessionOption = (value: string) => `Session override (${value})…`;
const projectOption = (value: string) => `Trusted project override (${value})…`;
const globalOption = (value: string) => `Global default (${value})…`;
const memoryOption = (on: boolean) => `Session approval memory: ${on ? "on" : "off"} — toggle`;
const clearOption = "Clear session approvals — revoke approvals remembered in this session";
const INHERIT_SESSION = "Restore inheritance (clear session override)";
const INHERIT_PROJECT = "Restore inheritance (use global default)";

describe("permission resolution and persistence", () => {
  it("defaults to standard when global settings are missing, corrupt, or invalid", () => {
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default", legacy: false });
    writeFileSync(globalCanonical(), "{broken");
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "LITERAL_YOLO" }));
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "bogus" } }));
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default", legacy: false });
  });

  it("maps legacy flat values without silently widening them", () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session" }));
    expect(resolvePermission()).toEqual({ mode: "standard", source: "global", legacy: true, sessionMemory: true });
    for (const legacy of ["readOnly", "yolo"] as const) {
      writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: legacy }));
      expect(resolvePermission()).toEqual({ mode: legacy, source: "global", legacy: true, sessionMemory: false });
    }
  });

  it("preserves legacy global behavior across project edits and retires it on global clear", () => {
    setTrustedProjectRoot(projectDir);
    for (const legacy of ["readOnly", "yolo", "session"] as const) {
      writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: legacy, unrelated: 7 }));
      const before = resolvePermission();
      expect(saveProjectPermissionMode(projectDir, "standard")).toBe(true);
      expect(resolvePermission()).toEqual(before);
      expect(resolvePermission({ project: projectDir, projectTrusted: false })).toEqual(before);
      expect(resolvePermission({ project: projectDir, projectTrusted: true })).toMatchObject({ mode: "standard", source: "project" });
      expect(saveProjectPermissionMode(projectDir, undefined)).toBe(true);
      expect(resolvePermission({ project: projectDir, projectTrusted: true })).toEqual(before);
      expect(saveGlobalPermissionMode(undefined)).toBe(true);
      expect(resolvePermission()).toEqual({ mode: "standard", source: "default", legacy: false, sessionMemory: false });
      const persisted = readGlobal();
      writeFileSync(globalCanonical(), JSON.stringify(persisted));
      expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default", legacy: false });
      expect(persisted.unrelated).toBe(7);
    }
  });

  it("v2 permission section supersedes the legacy flat key", () => {
    writeFileSync(globalCanonical(), JSON.stringify({
      permissionMode: "yolo",
      permission: { version: 2, global: "standard" },
    }));
    expect(resolvePermission()).toEqual({ mode: "standard", source: "global", legacy: false, sessionMemory: false });
  });

  it("resolves session > trusted project > global > default and isolates untrusted projects", () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectCanonical(), JSON.stringify({ permission: { version: 2, global: "yolo" } }));
    // Project file forgery is stripped and can never grant anything.
    expect(loadSettings(projectDir, { projectTrusted: true }).permission).toBeUndefined();
    writeFileSync(globalCanonical(), JSON.stringify({
      permission: { version: 2, global: "readOnly", projects: { [projectKey]: { mode: "yolo" } } },
    }));
    expect(resolvePermission({ project: projectDir })).toEqual({
      mode: "readOnly", source: "global", legacy: false, sessionMemory: false,
    });
    expect(resolvePermission({ project: projectDir, projectTrusted: true })).toEqual({
      mode: "yolo", source: "project", legacy: false, sessionMemory: false,
    });
    setTrustedProjectRoot(projectDir);
    expect(resolvePermission({ project: projectDir })).toMatchObject({ mode: "yolo", source: "project" });
    setSessionPermissionOverride("session-abc", "standard");
    expect(resolvePermission({ sessionId: "session-abc", project: projectDir })).toMatchObject({
      mode: "standard", source: "session",
    });
    expect(resolvePermission({ sessionId: "other", project: projectDir })).toMatchObject({
      mode: "yolo", source: "project",
    });
  });

  it("saveGlobalPermissionMode writes the v2 section, preserves unknown fields and projects, and never writes the legacy key", () => {
    writeFileSync(globalCanonical(), JSON.stringify({
      maxConcurrent: 8,
      weirdField: { a: 1 },
      permissionMode: "readOnly",
      permission: { version: 2, projects: { [projectKey]: { mode: "yolo" } } },
    }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectCanonical(), JSON.stringify({ maxConcurrent: 2 }));
    const projectBefore = readFileSync(projectCanonical());
    for (const mode of ["standard", "readOnly", "yolo"] as const) {
      expect(saveGlobalPermissionMode(mode)).toBe(true);
      expect(resolvePermission()).toMatchObject({ mode, source: "global", legacy: false });
    }
    expect(readGlobal()).toEqual({
      maxConcurrent: 8,
      weirdField: { a: 1 },
      permissionMode: "readOnly",
      permission: { version: 2, global: "yolo", projects: { [projectKey]: { mode: "yolo" } } },
    });
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
  });

  it("patches only one permission layer, preserving unknown fields and unrelated legacy settings", () => {
    setTrustedProjectRoot(projectDir);
    const raw = { sessionMaxTurns: 25, permission: { version: 2, future: true, projects: {
      [projectKey]: { mode: "standard", future: "留存" }, elsewhere: { mode: "future" },
    } } };
    writeFileSync(globalCanonical(), "﻿" + JSON.stringify(raw));
    expect(saveGlobalPermissionMode("readOnly")).toBe(true);
    expect(saveProjectPermissionMode(projectDir, "yolo")).toBe(true);
    raw.permission.projects[projectKey]!.mode = "yolo";
    expect(readGlobal()).toEqual({ ...raw, permission: { ...raw.permission, global: "readOnly" } });
  });

  it("saves and resolves a permission beyond the former file limit", () => {
    const before = JSON.stringify({ data: "a".repeat(1_048_540) });
    writeFileSync(globalCanonical(), before);
    expect(saveGlobalPermissionMode("yolo")).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toMatchObject({ data: "a".repeat(1_048_540), permission: { version: 2, global: "yolo" } });
    expect(resolvePermission().mode).toBe("yolo");
  });

  it("rejects invalid modes and fails closed when the global file is corrupt", () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" }, keep: true }));
    expect(isPermissionMode("yolo")).toBe(true);
    expect(isPermissionMode("session")).toBe(false);
    expect(isPermissionMode("YOLO")).toBe(false);
    expect(saveGlobalPermissionMode("totally" as any)).toBe(false);
    expect(saveGlobalPermissionMode("session" as any)).toBe(false);
    expect(readGlobal()).toEqual({ permission: { version: 2, global: "standard" }, keep: true });

    writeFileSync(globalCanonical(), "{broken");
    const before = readFileSync(globalCanonical());
    expect(saveGlobalPermissionMode("yolo")).toBe(false);
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
    expect(readFileSync(globalCanonical()).equals(before)).toBe(true);
  });

  it("saveProjectPermissionMode requires trust, keys by canonical path, and supports inherit", () => {
    expect(saveProjectPermissionMode(projectDir, "yolo")).toBe(false);
    expect(existsSync(globalCanonical())).toBe(false);
    setTrustedProjectRoot(projectDir);
    writeFileSync(globalCanonical(), JSON.stringify({
      permission: { version: 2, global: "readOnly" },
      keep: 1,
    }));
    expect(saveProjectPermissionMode(projectDir, "yolo")).toBe(true);
    expect(readGlobal()).toEqual({
      permission: { version: 2, global: "readOnly", projects: { [projectKey]: { mode: "yolo" } } },
      keep: 1,
    });
    expect(resolvePermission({ project: projectDir })).toMatchObject({ mode: "yolo", source: "project" });
    expect(saveProjectPermissionMode(projectDir, undefined)).toBe(true);
    expect(readGlobal()).toEqual({ permission: { version: 2, global: "readOnly" }, keep: 1 });
    expect(resolvePermission({ project: projectDir })).toMatchObject({ mode: "readOnly", source: "global" });
  });

  it("invalidates only sessions whose effective project permission changed", () => {
    const other = mkdtempSync(join(tmpdir(), "pi-perm-other-project-"));
    try {
      setTrustedProjectRoot(projectDir);
      writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
      const projectEpoch = permissionEpoch("session-abc", projectDir);
      const otherEpoch = permissionEpoch("other-session", other);
      expect(saveProjectPermissionMode(projectDir, "yolo")).toBe(true);
      expect(permissionEpoch("session-abc", projectDir)).not.toBe(projectEpoch);
      expect(permissionEpoch("other-session", other)).toBe(otherEpoch);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("project saveSettings never writes permission keys and global-only merge keeps the global section", () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    expect(saveSettings(
      { maxConcurrent: 3, permissionMode: "yolo", permission: { version: 2, global: "yolo" } } as any,
      projectDir,
      { projectTrusted: true },
    )).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({ maxConcurrent: 3 });
    expect(existsSync(globalCanonical())).toBe(false);
  });
});

describe("showPermissionModeMenu", () => {
  it("shows the effective mode, source, each layer and session memory", async () => {
    setTrustedProjectRoot(projectDir);
    writeFileSync(globalCanonical(), JSON.stringify({
      permission: { version: 2, global: "readOnly", projects: { [projectKey]: { mode: "yolo" } } },
    }));
    setSessionPermissionOverride("session-abc", "standard");
    const h = fakeCtx();
    h.answer(undefined);

    await showPermissionModeMenu(h.ctx);

    expect(h.select).toHaveBeenCalledTimes(1);
    const [prompt, options] = h.select.mock.calls[0];
    expect(prompt).toContain("effective: standard");
    expect(prompt).toContain("from current session");
    expect(prompt).toContain("session: standard");
    expect(prompt).toContain("project: YOLO");
    expect(prompt).toContain("global: auto-approve read-only");
    expect(prompt).toContain("memory: off");
    expect(options).toHaveLength(5);
    expect(options).toContain(sessionOption("standard"));
    expect(options).toContain(projectOption("YOLO"));
    expect(options).toContain(globalOption("auto-approve read-only"));
    expect(options).toContain(memoryOption(false));
    expect(options).toContain(clearOption);
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
  });

  it("sets and restores a session-only override without touching shared config", async () => {
    const before = JSON.stringify({ permission: { version: 2, global: "standard" } });
    writeFileSync(globalCanonical(), before);
    const h = fakeCtx();
    h.answer(
      sessionOption("inherit"),
      "YOLO",
      sessionOption("YOLO"),
      INHERIT_SESSION,
      undefined,
    );

    await showPermissionModeMenu(h.ctx);

    expect(getSessionPermissionOverride("session-abc")).toBeUndefined();
    expect(clearSessionApprovals).toHaveBeenCalledTimes(2);
    expect(readFileSync(globalCanonical(), "utf8")).toBe(before);
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    const secondPrompt = h.select.mock.calls[2][0];
    expect(secondPrompt).toContain("effective: YOLO");
    expect(secondPrompt).toContain("from current session");
    const thirdPrompt = h.select.mock.calls[4][0];
    expect(thirdPrompt).toContain("effective: standard");
    expect(thirdPrompt).toContain("from global default");
    expect(h.notify.mock.calls.some(([m]) => String(m).includes("Session override set to YOLO"))).toBe(true);
    expect(h.notify.mock.calls.some(([m]) => String(m).includes("Session override cleared"))).toBe(true);
  });

  it("sets and clears a trusted-project override with read-back and grant invalidation", async () => {
    setTrustedProjectRoot(projectDir);
    writeFileSync(globalCanonical(), JSON.stringify({
      permission: { version: 2, global: "standard" },
      keep: 7,
    }));
    const h = fakeCtx(true);
    h.answer(
      projectOption("inherit"),
      "YOLO",
      projectOption("YOLO"),
      INHERIT_PROJECT,
      undefined,
    );

    await showPermissionModeMenu(h.ctx);

    expect(readGlobal()).toEqual({ permission: { version: 2, global: "standard" }, keep: 7 });
    expect(invalidatePermissionGrants).toHaveBeenCalledTimes(2);
    expect(h.select.mock.calls[2][0]).toContain("effective: YOLO");
    expect(h.select.mock.calls[2][0]).toContain("from trusted project");
    expect(h.notify.mock.calls.some(([m]) => String(m).includes("Project override set to YOLO"))).toBe(true);
    expect(h.notify.mock.calls.some(([m]) => String(m).includes("Project override cleared"))).toBe(true);
  });

  it("hides project overrides for untrusted projects", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    const h = fakeCtx(false);
    h.answer(undefined);

    await showPermissionModeMenu(h.ctx);

    const [prompt, options] = h.select.mock.calls[0];
    expect(prompt).toContain("project: unavailable (untrusted project)");
    expect(options).toHaveLength(4);
    expect(options).not.toContain(projectOption("inherit"));
  });

  it("migrates a legacy value only when a layer is explicitly selected", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "readOnly", keepMe: 1 }));
    const h = fakeCtx();
    h.answer(globalOption("auto-approve read-only (legacy)"), "standard", undefined);

    await showPermissionModeMenu(h.ctx);

    const [prompt] = h.select.mock.calls[0];
    expect(prompt).toContain("effective: auto-approve read-only");
    expect(prompt).toContain("legacy permission value kept at its old scope");
    expect(readGlobal()).toEqual({
      permissionMode: "readOnly",
      keepMe: 1,
      permission: { version: 2, global: "standard" },
    });
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "global", legacy: false });
    expect(invalidatePermissionGrants).toHaveBeenCalledTimes(1);
  });

  it("turns session approval memory on without clearing grants", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    const h = fakeCtx();
    h.answer(memoryOption(false), undefined);

    await showPermissionModeMenu(h.ctx);

    expect(resolvePermission({ sessionId: "session-abc" }).sessionMemory).toBe(true);
    expect(clearSessionOrdinaryGrants).not.toHaveBeenCalled();
    expect(h.notify.mock.calls[0][0]).toContain("Session approval memory on");
    expect(h.notify.mock.calls[0][0]).toContain("may be reused");
  });

  it("turning session approval memory off clears ordinary grants but keeps Git metadata dedup", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    setSessionApprovalMemory("session-abc", true);
    const h = fakeCtx();
    h.answer(memoryOption(true), undefined);

    await showPermissionModeMenu(h.ctx);

    expect(resolvePermission({ sessionId: "session-abc" }).sessionMemory).toBe(false);
    expect(clearSessionOrdinaryGrants).toHaveBeenCalledTimes(1);
    expect(clearSessionOrdinaryGrants).toHaveBeenCalledWith("session-abc");
    expect(h.notify.mock.calls[0][0]).toContain("Session approval memory off");
    expect(h.notify.mock.calls[0][0]).toContain("Git ignore metadata dedup still applies");
  });

  it("clear entry revokes this session's approvals without touching mode or memory", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    setSessionPermissionOverride("session-abc", "yolo");
    const h = fakeCtx();
    h.answer(clearOption, undefined);

    await showPermissionModeMenu(h.ctx);

    expect(clearSessionApprovals).toHaveBeenCalledTimes(1);
    expect(clearSessionApprovals).toHaveBeenCalledWith("session-abc");
    expect(clearSessionGrants).not.toHaveBeenCalled();
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(getSessionPermissionOverride("session-abc")).toBe("yolo");
    expect(h.notify).toHaveBeenCalledWith(
      "Session approvals cleared; later requests in this session will be re-evaluated.",
      "info",
    );
  });

  it("warns without mutating when no session id exists", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    const h = fakeCtx(true, null);
    h.answer(sessionOption("inherit"), clearOption, memoryOption(false), undefined);

    await showPermissionModeMenu(h.ctx);

    expect(h.notify.mock.calls.map(([m]) => String(m))).toEqual([
      "Cannot set a session override: no active session id in this context.",
      "Cannot clear session approvals: no active session id in this context.",
      "Cannot change session approval memory: no active session id in this context.",
    ]);
    expect(clearSessionApprovals).not.toHaveBeenCalled();
    expect(clearSessionOrdinaryGrants).not.toHaveBeenCalled();
  });

  it("cancel, unknown option and unchanged selections write nothing and emit no teardown", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" }, keep: true }));
    const before = readFileSync(globalCanonical(), "utf8");

    const cancelled = fakeCtx();
    cancelled.answer(undefined);
    await showPermissionModeMenu(cancelled.ctx);
    expect(cancelled.select).toHaveBeenCalledTimes(1);
    expect(cancelled.notify).not.toHaveBeenCalled();

    const unknown = fakeCtx();
    unknown.answer("YOLO!!!", undefined);
    await showPermissionModeMenu(unknown.ctx);
    expect(unknown.notify).toHaveBeenCalledWith(
      "Invalid permission mode option — please select again.",
      "warning",
    );

    const sameGlobal = fakeCtx();
    sameGlobal.answer(globalOption("standard"), "standard ◀ current", undefined);
    await showPermissionModeMenu(sameGlobal.ctx);
    expect(sameGlobal.notify).toHaveBeenCalledWith("Global default already standard.", "info");

    const sameSession = fakeCtx();
    sameSession.answer(sessionOption("inherit"), `${INHERIT_SESSION} ◀ current`, undefined);
    await showPermissionModeMenu(sameSession.ctx);
    expect(sameSession.notify).toHaveBeenCalledWith("Session override already inherits.", "info");

    expect(readFileSync(globalCanonical(), "utf8")).toBe(before);
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(clearSessionOrdinaryGrants).not.toHaveBeenCalled();
  });

  it("clears the global override back to the built-in default", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "yolo" }, keep: 7 }));
    const h = fakeCtx();
    h.answer(globalOption("YOLO"), "Restore inheritance (use built-in standard)", undefined);
    await showPermissionModeMenu(h.ctx);
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
    expect(readGlobal()).toEqual({ permission: { version: 2, globalMigrated: true }, keep: 7 });
  });

  it("a failed global save keeps the old effective mode and grants, warns and loops", async () => {
    writeFileSync(globalCanonical(), "{broken");
    const h = fakeCtx();
    h.answer(globalOption("standard (default)"), "YOLO", undefined);

    await showPermissionModeMenu(h.ctx);

    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(resolvePermission()).toMatchObject({ mode: "standard", source: "default" });
    const [message, level] = h.notify.mock.calls.at(-1)!;
    expect(level).toBe("warning");
    expect(message).toContain("Failed to persist global default YOLO");
    expect(message).toContain("effective mode unchanged");
    expect(h.select.mock.calls).toHaveLength(3);
  });

  it("renders Chinese labels, effective/source header and memory status", async () => {
    setLanguage("zh");
    writeFileSync(globalCanonical(), JSON.stringify({
      permission: { version: 2, global: "readOnly", projects: { [projectKey]: { mode: "yolo" } } },
    }));
    setTrustedProjectRoot(projectDir);
    const h = fakeCtx();
    h.answer(undefined);

    await showPermissionModeMenu(h.ctx);

    const [prompt, options] = h.select.mock.calls[0];
    expect(prompt).toContain("当前生效：YOLO");
    expect(prompt).toContain("来自可信项目");
    expect(prompt).toContain("会话覆盖：继承");
    expect(prompt).toContain("项目覆盖：YOLO");
    expect(prompt).toContain("全局默认：自动批准只读");
    expect(prompt).toContain("会话记忆：关");
    expect(options).toContain("会话覆盖（继承）…");
    expect(options).toContain("可信项目覆盖（YOLO）…");
    expect(options).toContain("全局默认（自动批准只读）…");
    expect(options).toContain("会话批准记忆：关 — 切换");
    expect(options).toContain("清除会话批准 — 撤销本会话已记录的批准");
  });

  it("re-reads effective state each loop iteration after a save", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    const h = fakeCtx();
    h.answer(globalOption("standard"), "YOLO", undefined);

    await showPermissionModeMenu(h.ctx);

    expect(h.select.mock.calls[0][0]).toContain("effective: standard");
    expect(h.select.mock.calls[2][0]).toContain("effective: YOLO");
    expect(h.select.mock.calls[2][0]).toContain("from global default");
    expect(invalidatePermissionGrants).toHaveBeenCalledTimes(1);
  });

  it("stops without mutation when the session or host liveness changes during selection", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    let sessionId = "session-abc";
    const session = fakeCtx();
    session.ctx.sessionManager.getSessionId = () => sessionId;
    session.select.mockImplementationOnce(async () => {
      sessionId = "session-other";
      return clearOption;
    });

    await showPermissionModeMenu(session.ctx);

    expect(session.select).toHaveBeenCalledTimes(1);
    expect(clearSessionApprovals).not.toHaveBeenCalled();
    expect(session.notify).not.toHaveBeenCalled();

    let alive = true;
    const host = fakeCtx();
    host.select.mockImplementationOnce(async () => {
      alive = false;
      return globalOption("standard");
    });

    await showPermissionModeMenu(host.ctx, () => alive);

    expect(host.select).toHaveBeenCalledTimes(1);
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(host.notify).not.toHaveBeenCalled();
  });

  it("saves the live trusted project even when another session replaced the cached root", async () => {
    setTrustedProjectRoot(globalDirAgentDir);
    const h = fakeCtx();
    h.answer(projectOption("inherit"), "auto-approve read-only", undefined);
    await showPermissionModeMenu(h.ctx);
    expect(readGlobal().permission.projects[projectKey]).toEqual({ mode: "readOnly" });
  });

  it("rejects a stale project picker and direct writes after persisted denial despite cached trust", async () => {
    setTrustedProjectRoot(projectDir);
    const h = fakeCtx();
    const store = new ProjectTrustStore(globalDirAgentDir);
    store.set(projectDir, true);
    h.select.mockResolvedValueOnce(projectOption("inherit")).mockImplementationOnce(async () => {
      store.set(projectDir, false);
      return "YOLO";
    });
    await showPermissionModeMenu(h.ctx);
    expect(h.ctx.isProjectTrusted()).toBe(true);
    expect(h.notify).toHaveBeenCalledWith("Settings changed — please select again.", "warning");
    expect(h.select.mock.calls.at(-1)?.[0]).toContain("project: unavailable (untrusted project)");
    expect(h.select.mock.calls.at(-1)?.[1]).not.toContain(projectOption("inherit"));
    expect(saveProjectPermissionMode(projectDir, "yolo", h.ctx)).toBe(false);
    expect(saveProjectPermissionMode(projectDir, "yolo")).toBe(false);
    expect(existsSync(globalCanonical())).toBe(false);
  });

  it("invalidates only the host-untrusted inheritor when another session trusts the same project", () => {
    setTrustedProjectRoot(projectDir);
    const trusted = fakeCtx(true, "trusted").ctx;
    const denied = fakeCtx(false, "denied").ctx;
    expect(saveProjectPermissionMode(projectDir, "readOnly", trusted)).toBe(true);
    expect(saveGlobalPermissionMode("standard")).toBe(true);
    const pinned = permissionEpoch("trusted", projectDir, currentTrust(trusted));
    const inherited = permissionEpoch("denied", projectDir, currentTrust(denied));
    expect(saveGlobalPermissionMode("yolo")).toBe(true);
    expect(saveGlobalPermissionMode("standard")).toBe(true);
    expect(permissionEpoch("denied", projectDir)).not.toBe(inherited);
    expect(permissionEpoch("trusted", projectDir)).toBe(pinned);
  });

  it("invalidates a global round trip when persisted denial makes a stored project override inactive", () => {
    setTrustedProjectRoot(projectDir);
    const { ctx } = fakeCtx();
    expect(saveProjectPermissionMode(projectDir, "readOnly", ctx)).toBe(true);
    const pinned = permissionEpoch("session-abc", projectDir, currentTrust(ctx));
    expect(saveGlobalPermissionMode("yolo")).toBe(true);
    expect(permissionEpoch("session-abc", projectDir)).toBe(pinned);
    new ProjectTrustStore(globalDirAgentDir).set(projectDir, false);
    const request = { sessionId: "session-abc", project: projectDir, projectTrusted: currentTrust(ctx) };
    expect(resolvePermission(request)).toMatchObject({ source: "global", mode: "yolo" });
    const inherited = permissionEpoch(request.sessionId, request.project, request.projectTrusted);
    expect(saveGlobalPermissionMode("standard")).toBe(true);
    expect(saveGlobalPermissionMode("yolo")).toBe(true);
    expect(resolvePermission(request)).toMatchObject({ source: "global", mode: "yolo" });
    expect(permissionEpoch(request.sessionId, request.project)).not.toBe(inherited);
  });

  it("rejects live trust loss even when the cached root still says trusted", async () => {
    setTrustedProjectRoot(projectDir);
    const h = fakeCtx();
    h.select.mockResolvedValueOnce(projectOption("inherit")).mockImplementationOnce(async () => {
      h.ctx.isProjectTrusted = () => false;
      return "YOLO";
    });
    await showPermissionModeMenu(h.ctx);
    expect(existsSync(globalCanonical())).toBe(false);
    expect(h.select.mock.calls.at(-1)?.[1]).not.toContain(projectOption("inherit"));
  });

  it("rejects a stale picker when another session changed the default", async () => {
    const h = fakeCtx();
    h.select.mockResolvedValueOnce(globalOption("standard (default)")).mockImplementationOnce(async () => {
      saveGlobalPermissionMode("readOnly");
      return "YOLO";
    });
    await showPermissionModeMenu(h.ctx);
    expect(resolvePermission().mode).toBe("readOnly");
  });

  it("rejects a stale nested-scope response after a language switch", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permission: { version: 2, global: "standard" } }));
    const h = fakeCtx();
    let calls = 0;
    h.select.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return sessionOption("inherit");
      if (calls === 2) {
        setLanguage("zh");
        return "YOLO";
      }
      return undefined;
    });

    await showPermissionModeMenu(h.ctx);

    expect(getSessionPermissionOverride("session-abc")).toBeUndefined();
    expect(clearSessionOrdinaryGrants).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith("设置已变化，请重新选择。", "warning");
    expect(h.select).toHaveBeenCalledTimes(3);
  });
});

it("shares one parse across permission and settings checks but notices same-size revocation", () => {
  const raw = JSON.stringify({ permissionMode: "yolo", marker: "parse-count-fixture" });
  writeFileSync(globalCanonical(), raw);
  const parse = vi.spyOn(JSON, "parse");
  try {
    for (let i = 0; i < 4; i++) {
      loadSettings(projectDir, { projectTrusted: false });
      expect(resolvePermission().mode).toBe("yolo");
    }
    expect(parse.mock.calls.filter(([text]) => text === raw)).toHaveLength(1);
    writeFileSync(globalCanonical(), raw.replace("yolo", "oops"));
    expect(resolvePermission().mode).toBe("standard");
  } finally { parse.mockRestore(); }
});
