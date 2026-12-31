import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  linkSync: null as null | ((actual: typeof import("node:fs"), ...args: Parameters<typeof import("node:fs").linkSync>) => void),
  copyFileSync: null as null | ((actual: typeof import("node:fs"), ...args: Parameters<typeof import("node:fs").copyFileSync>) => void),
  writeFileSync: null as null | ((actual: typeof import("node:fs"), ...args: any[]) => void),
  closeSync: null as null | ((actual: typeof import("node:fs"), ...args: Parameters<typeof import("node:fs").closeSync>) => void),
  fsyncSync: null as null | ((actual: typeof import("node:fs"), ...args: Parameters<typeof import("node:fs").fsyncSync>) => void),
  renameSync: null as null | ((actual: typeof import("node:fs"), ...args: Parameters<typeof import("node:fs").renameSync>) => void),
  unlinkSync: null as null | ((actual: typeof import("node:fs"), ...args: Parameters<typeof import("node:fs").unlinkSync>) => void),
  symlinkPaths: new Set<string>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const stat = actual.lstatSync(...args);
      if (fsHooks.symlinkPaths.has(String(args[0]))) {
        return Object.assign(Object.create(stat), { isSymbolicLink: () => true });
      }
      return stat;
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (fsHooks.linkSync) return fsHooks.linkSync(actual, ...args);
      return actual.linkSync(...args);
    },
    copyFileSync: (...args: Parameters<typeof actual.copyFileSync>) => {
      if (fsHooks.copyFileSync) return fsHooks.copyFileSync(actual, ...args);
      return actual.copyFileSync(...args);
    },
    writeFileSync: (...args: any[]) => {
      if (fsHooks.writeFileSync) return fsHooks.writeFileSync(actual, ...args);
      return (actual.writeFileSync as any)(...args);
    },
    closeSync: (...args: Parameters<typeof actual.closeSync>) => {
      if (fsHooks.closeSync) return fsHooks.closeSync(actual, ...args);
      return actual.closeSync(...args);
    },
    fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
      if (fsHooks.fsyncSync) return fsHooks.fsyncSync(actual, ...args);
      return actual.fsyncSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsHooks.renameSync) return fsHooks.renameSync(actual, ...args);
      return actual.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (fsHooks.unlinkSync) return fsHooks.unlinkSync(actual, ...args);
      return actual.unlinkSync(...args);
    },
  };
});

import {
  loadSettings,
  saveAndEmitChanged,
  saveGlobalSetting,
  saveProjectSettingPatch,
  saveSettings,
  type SettingsAppliers,
} from "../src/settings.js";

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe("D1 settings file rename and migration", () => {
  let globalDir: string;
  let projectDir: string;
  let otherDir: string;
  let originalAgentDirEnv: string | undefined;

  const globalCanonical = () => join(globalDir, "forgeharness.json");
  const globalLegacy = () => join(globalDir, "subagents.json");
  const projectCanonical = (cwd = projectDir) => join(cwd, ".pi", "forgeharness.json");
  const projectLegacy = (cwd = projectDir) => join(cwd, ".pi", "subagents.json");

  const writeJson = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2));
  const writeProject = (file: string, value: unknown) => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeJson(file, value);
  };
  const tempFiles = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".tmp")) : []);

  beforeEach(() => {
    globalDir = mkdtempSync(join(tmpdir(), "pi-settings-d1-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-settings-d1-project-"));
    otherDir = mkdtempSync(join(tmpdir(), "pi-settings-d1-other-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
    for (const key of Object.keys(fsHooks) as Array<keyof typeof fsHooks>) {
      if (key !== "symlinkPaths") (fsHooks as any)[key] = null;
    }
    fsHooks.symlinkPaths.clear();
  });

  afterEach(() => {
    for (const key of Object.keys(fsHooks) as Array<keyof typeof fsHooks>) {
      if (key !== "symlinkPaths") (fsHooks as any)[key] = null;
    }
    fsHooks.symlinkPaths.clear();
    if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(otherDir, { recursive: true, force: true });
  });

  it("prefers the canonical file per scope without merging same-scope legacy fields", () => {
    writeJson(globalCanonical(), { maxConcurrent: 16 });
    writeJson(globalLegacy(), { graceTurns: 10, defaultMaxTurns: 99 });
    writeProject(projectCanonical(), { maxConcurrent: 4 });
    writeProject(projectLegacy(), { graceTurns: 7, defaultMaxTurns: 88 });

    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ maxConcurrent: 4 });
  });

  it("migrates a valid global legacy file byte-for-byte once and never writes the project", () => {
    const originalBytes = Buffer.from(
      '{\n\t"computerUse": true,\n  "maxConcurrent": 12,\n  "language": "zh",\n  "unknownField": "kept"\n}\n',
      "utf8",
    );
    writeFileSync(globalLegacy(), originalBytes);

    const first = loadSettings(projectDir, { projectTrusted: true });
    expect(first).toMatchObject({ computerUse: true, maxConcurrent: 12, language: "zh" });
    expect(readFileSync(globalCanonical()).equals(originalBytes)).toBe(true);
    expect(readFileSync(globalLegacy()).equals(originalBytes)).toBe(true);
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);
    const canonicalStat = readFileSync(globalCanonical());
    const second = loadSettings(projectDir, { projectTrusted: true });
    expect(second).toEqual(first);
    expect(readFileSync(globalCanonical()).equals(canonicalStat)).toBe(true);
    expect(readFileSync(globalLegacy()).equals(originalBytes)).toBe(true);
  });

  it("does not overwrite a concurrent canonical winner during migration", () => {
    writeJson(globalLegacy(), { maxConcurrent: 3, language: "zh" });
    fsHooks.linkSync = (actual, _existing, target) => {
      actual.writeFileSync(String(target), JSON.stringify({ maxConcurrent: 9, language: "en" }));
      throw errno("EEXIST");
    };

    const loaded = loadSettings(projectDir, { projectTrusted: true });
    expect(loaded.maxConcurrent).toBe(9);
    expect(loaded.language).toBe("en");
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ maxConcurrent: 9, language: "en" });
    expect(JSON.parse(readFileSync(globalLegacy(), "utf8"))).toEqual({ maxConcurrent: 3, language: "zh" });
  });

  it("continues with valid legacy values when migration copy fails", () => {
    const original = JSON.stringify({ maxConcurrent: 6, computerUse: true });
    writeFileSync(globalLegacy(), original);
    fsHooks.linkSync = () => { throw errno("EACCES"); };
    fsHooks.copyFileSync = () => { throw errno("EACCES"); };

    const loaded = loadSettings(projectDir, { projectTrusted: true });
    expect(loaded).toMatchObject({ maxConcurrent: 6, computerUse: true });
    expect(existsSync(globalCanonical())).toBe(false);
    expect(readFileSync(globalLegacy(), "utf8")).toBe(original);
    expect(tempFiles(globalDir)).toEqual([]);
  });

  it("does not copy symlinked or non-regular legacy files", () => {
    writeJson(globalLegacy(), { maxConcurrent: 5 });
    fsHooks.symlinkPaths.add(globalLegacy());
    expect(loadSettings(projectDir, { projectTrusted: true }).maxConcurrent).toBe(5);
    expect(existsSync(globalCanonical())).toBe(false);
    expect(tempFiles(globalDir)).toEqual([]);
    fsHooks.symlinkPaths.clear();

    rmSync(globalLegacy());
    mkdirSync(globalLegacy());
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    expect(existsSync(globalCanonical())).toBe(false);
  });

  it("trusted project legacy fallback is read-only and filtered until first project save", () => {
    const legacyBytes = JSON.stringify({
      computerUse: true,
      language: "zh",
      debugCapturePaths: { project: "/p/project", personal: "/p/personal" },
      subagentModel: "offline-script/script",
      defaultJoinMode: "group",
    });
    writeProject(projectLegacy(), JSON.parse(legacyBytes));
    writeFileSync(projectLegacy(), legacyBytes);

    const loaded = loadSettings(projectDir, { projectTrusted: true });
    expect(loaded).toEqual({
      debugCapturePaths: { project: "/p/project" },
      subagentModel: "offline-script/script",
      defaultJoinMode: "group",
    });
    expect(existsSync(projectCanonical())).toBe(false);
    expect(readFileSync(projectLegacy(), "utf8")).toBe(legacyBytes);

    expect(saveSettings({ defaultJoinMode: "async" }, projectDir, { projectTrusted: true })).toBe(true);
    expect(existsSync(projectCanonical())).toBe(true);
    const written = JSON.parse(readFileSync(projectCanonical(), "utf8"));
    expect(written).toEqual({
      debugCapturePaths: { project: "/p/project" },
      subagentModel: "offline-script/script",
      defaultJoinMode: "async",
    });
    expect(written.computerUse).toBeUndefined();
    expect(written.language).toBeUndefined();
    expect(written.debugCapturePaths.personal).toBeUndefined();
    expect(readFileSync(projectLegacy(), "utf8")).toBe(legacyBytes);
  });

  it("never reads, migrates, or writes project files for untrusted projects", () => {
    writeProject(projectCanonical(), { maxConcurrent: 4, language: "zh" });
    writeProject(projectLegacy(), { maxConcurrent: 8, language: "zh" });
    writeJson(globalCanonical(), { maxConcurrent: 16, language: "en" });
    const before = readFileSync(projectCanonical(), "utf8");

    expect(loadSettings(projectDir, { projectTrusted: false })).toEqual({ maxConcurrent: 16, language: "en" });
    expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: false })).toBe(false);
    expect(readFileSync(projectCanonical(), "utf8")).toBe(before);
  });

  it("ignores project language/computerUse even in canonical project files and keeps global values", () => {
    writeJson(globalCanonical(), { computerUse: true, language: "en" });
    writeProject(projectCanonical(), {
      computerUse: false,
      language: "zh",
      debugCapturePaths: { project: "/p", personal: "/secret" },
      maxConcurrent: 2,
    });

    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({
      computerUse: true,
      language: "en",
      debugCapturePaths: { project: "/p" },
      maxConcurrent: 2,
    });
  });

  it("does not fall back to valid legacy when the canonical file is corrupt, and refuses to overwrite it", () => {
    writeFileSync(globalCanonical(), "{broken");
    writeJson(globalLegacy(), { maxConcurrent: 9 });
    const corruptBytes = readFileSync(globalCanonical());
    writeProject(projectCanonical(), "null");
    writeProject(projectLegacy(), { defaultJoinMode: "group" });
    const projectBytes = readFileSync(projectCanonical());

    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    expect(saveGlobalSetting("language", "zh")).toBe(false);
    expect(saveSettings({ maxConcurrent: 3 }, projectDir, { projectTrusted: true })).toBe(false);
    expect(readFileSync(globalCanonical()).equals(corruptBytes)).toBe(true);
    expect(readFileSync(projectCanonical()).equals(projectBytes)).toBe(true);
    expect(tempFiles(globalDir)).toEqual([]);
    expect(tempFiles(join(projectDir, ".pi"))).toEqual([]);
  });

  it.each(["{broken", "[]", '"text"', "null"])(
    "refuses to create canonical from corrupt legacy content %s",
    (content) => {
      writeFileSync(globalLegacy(), content);
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      writeFileSync(projectLegacy(), content);

      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      expect(saveGlobalSetting("language", "zh")).toBe(false);
      expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true })).toBe(false);
      expect(existsSync(globalCanonical())).toBe(false);
      expect(existsSync(projectCanonical())).toBe(false);
      expect(readFileSync(globalLegacy(), "utf8")).toBe(content);
      expect(readFileSync(projectLegacy(), "utf8")).toBe(content);
    },
  );

  it("retains valid deprecated aliases during a narrow unrelated save when canonical values are invalid", () => {
    writeProject(projectCanonical(), {
      maxAgentsPerSession: -1,
      sessionMaxSpawns: 12,
      maxTotalTurnsPerSession: "bad",
      sessionMaxTurns: 80,
      maxConcurrent: 4,
    });
    expect(loadSettings(projectDir, { projectTrusted: true })).toMatchObject({
      maxAgentsPerSession: 12,
      maxTotalTurnsPerSession: 80,
    });
    const result = saveProjectSettingPatch(
      "maxConcurrent",
      { maxConcurrent: 6 },
      projectDir,
      { projectTrusted: true },
    );
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toMatchObject({
      maxAgentsPerSession: 12,
      maxTotalTurnsPerSession: 80,
      maxConcurrent: 6,
    });
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8")).sessionMaxSpawns).toBeUndefined();
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8")).sessionMaxTurns).toBeUndefined();
  });

  it("preserves file-only fields and normalizes deprecated aliases on a normal save", () => {
    writeProject(projectCanonical(), {
      maxConcurrent: 1,
      subagentModel: "offline-script/script",
      footerStatus: { enabled: true, position: "left" },
      dashboardKeybindings: { quit: ["q"] },
      orchestrationMode: "crew",
      sessionMaxSpawns: 10,
      sessionMaxTurns: 500,
    });

    expect(saveSettings({ maxConcurrent: 5 }, projectDir, { projectTrusted: true })).toBe(true);
    const written = JSON.parse(readFileSync(projectCanonical(), "utf8"));
    expect(written.maxConcurrent).toBe(5);
    expect(written.subagentModel).toBe("offline-script/script");
    expect(written.footerStatus).toEqual({ enabled: true, position: "left" });
    expect(written.dashboardKeybindings).toEqual({ quit: ["q"] });
    expect(written.orchestrationMode).toBe("crew");
    // Deprecated aliases are normalized during read, but a full settings save
    // whose snapshot omits session limits does not resurrect them.
    expect(written.maxAgentsPerSession).toBeUndefined();
    expect(written.maxTotalTurnsPerSession).toBeUndefined();
    expect(written.sessionMaxSpawns).toBeUndefined();
    expect(written.sessionMaxTurns).toBeUndefined();

    expect(saveSettings({ maxConcurrent: 5, maxAgentsPerSession: 10, maxTotalTurnsPerSession: 500 }, projectDir, { projectTrusted: true })).toBe(true);
    const withLimits = JSON.parse(readFileSync(projectCanonical(), "utf8"));
    expect(withLimits.maxAgentsPerSession).toBe(10);
    expect(withLimits.maxTotalTurnsPerSession).toBe(500);
    expect(withLimits.sessionMaxSpawns).toBeUndefined();
    expect(withLimits.sessionMaxTurns).toBeUndefined();
  });

  it("requires a global opt-in for one-shot workflow preconfirmation", () => {
    writeJson(globalCanonical(), { language: "en" });
    writeProject(projectCanonical(), { workflowAutoStart: true });
    expect(loadSettings(projectDir, { projectTrusted: true }).workflowAutoStart).toBeUndefined();
    expect(saveGlobalSetting("workflowAutoStart", true)).toBe(true);
    expect(loadSettings(projectDir, { projectTrusted: true }).workflowAutoStart).toBe(true);
    expect(saveGlobalSetting("workflowAutoStart", false)).toBe(true);
    expect(loadSettings(projectDir, { projectTrusted: true }).workflowAutoStart).toBe(false);
  });

  it("progressive disclosure preference is a global explicit patch and rejects invalid values", () => {
    writeJson(globalCanonical(), { language: "en", maxConcurrent: 8 });
    writeProject(projectCanonical(), { maxConcurrent: 3, progressiveToolDisclosure: true });
    expect(loadSettings(projectDir, { projectTrusted: true }).progressiveToolDisclosure).toBeUndefined();
    const projectBefore = readFileSync(projectCanonical());
    const emit = vi.fn();
    const toast = saveAndEmitChanged(
      { progressiveToolDisclosure: false, maxConcurrent: 1 },
      "Disclosure preference disabled",
      emit,
      projectDir,
      { settingId: "progressiveToolDisclosure", globalPatch: { progressiveToolDisclosure: false } },
    );
    expect(toast).toEqual({ message: "Disclosure preference disabled", level: "info" });
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      language: "en",
      maxConcurrent: 8,
      progressiveToolDisclosure: false,
    });
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
    expect(loadSettings(projectDir, { projectTrusted: true }).progressiveToolDisclosure).toBe(false);
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { progressiveToolDisclosure: false },
      persisted: true,
    });
    const projectEmit = vi.fn();
    const projectToast = saveAndEmitChanged(
      { progressiveToolDisclosure: true },
      "Disclosure preference enabled",
      projectEmit,
      projectDir,
      { scope: "project", settingId: "progressiveToolDisclosure", projectTrusted: true, projectPatch: { progressiveToolDisclosure: true } },
    );
    expect(projectToast.level).toBe("warning");
    expect(projectEmit).toHaveBeenCalledWith("subagents:settings_changed", { settings: {}, persisted: false });
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8")).progressiveToolDisclosure).toBe(false);
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
    expect(saveGlobalSetting("progressiveToolDisclosure", "yes" as any)).toBe(false);
    const globalBeforeFailure = readFileSync(globalCanonical());
    fsHooks.writeFileSync = (actual, ...args) => {
      if (typeof args[0] === "number") throw errno("EIO");
      return (actual.writeFileSync as any)(...args);
    };
    try {
      const failedEmit = vi.fn();
      const failedToast = saveAndEmitChanged(
        { progressiveToolDisclosure: true },
        "Disclosure preference enabled",
        failedEmit,
        projectDir,
        { settingId: "progressiveToolDisclosure", globalPatch: { progressiveToolDisclosure: true } },
      );
      expect(failedToast.level).toBe("warning");
      expect(failedEmit).toHaveBeenCalledWith("subagents:settings_changed", { settings: {}, persisted: false });
      expect(readFileSync(globalCanonical()).equals(globalBeforeFailure)).toBe(true);
    } finally {
      fsHooks.writeFileSync = null;
    }
    const missingPatchEmit = vi.fn();
    const missingPatchToast = saveAndEmitChanged(
      { progressiveToolDisclosure: true },
      "Disclosure preference enabled",
      missingPatchEmit,
      projectDir,
      { settingId: "progressiveToolDisclosure" },
    );
    expect(missingPatchToast.level).toBe("warning");
    expect(missingPatchEmit).toHaveBeenCalledWith("subagents:settings_changed", { settings: {}, persisted: false });
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8")).progressiveToolDisclosure).toBe(false);
    expect(loadSettings(projectDir, { projectTrusted: true }).progressiveToolDisclosure).toBe(false);
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
  });

  it("global single-key save only changes that key and leaves the project untouched", () => {
    writeJson(globalCanonical(), { computerUse: false, language: "en", subagentModel: "p/m" });
    writeProject(projectCanonical(), { maxConcurrent: 2 });
    const projectBefore = readFileSync(projectCanonical());
    const legacyGlobalBefore = JSON.stringify({ computerUse: false });

    expect(saveGlobalSetting("language", "zh")).toBe(true);
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      computerUse: false,
      language: "zh",
      subagentModel: "p/m",
    });
    expect(saveGlobalSetting("language", "bogus" as any)).toBe(false);
    expect(saveGlobalSetting("computerUse", "yes" as any)).toBe(false);
    expect(JSON.stringify({ computerUse: false })).toBe(legacyGlobalBefore);
  });

  it("project save never writes global-only or personal path keys and never touches global", () => {
    writeJson(globalCanonical(), { computerUse: true, language: "zh", maxConcurrent: 9 });
    const globalBefore = readFileSync(globalCanonical());
    expect(saveSettings({
      maxConcurrent: 2,
      computerUse: false,
      language: "en",
      debugCapturePaths: { project: "/p", personal: "/secret" },
      subagentModel: "p/m",
    }, projectDir, { projectTrusted: true })).toBe(true);
    expect(readFileSync(globalCanonical()).equals(globalBefore)).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({
      maxConcurrent: 2,
      debugCapturePaths: { project: "/p" },
      subagentModel: "p/m",
    });
  });

  it("saves only to an explicitly trusted cwd, not process.cwd()", () => {
    writeJson(globalCanonical(), { maxConcurrent: 9 });
    expect(saveSettings({ maxConcurrent: 3 }, projectDir, { projectTrusted: true })).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(projectDir), "utf8")).maxConcurrent).toBe(3);
    expect(existsSync(join(otherDir, ".pi"))).toBe(false);
  });

  it("reports an occupied global writer without touching the lock", () => {
    writeJson(globalCanonical(), { progressiveToolDisclosure: false });
    const lock = globalCanonical() + ".writer";
    mkdirSync(lock);
    const result = saveAndEmitChanged({}, "saved", vi.fn(), projectDir, { settingId: "progressiveToolDisclosure", globalPatch: { progressiveToolDisclosure: true } });
    expect(result.level).toBe("warning");
    expect(result.error).toContain(".writer");
    expect(result.error).toContain("retry");
    expect(existsSync(lock)).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8")).progressiveToolDisclosure).toBe(false);
  });

  it("rejects a competing writer without removing its lock, then saves after release", () => {
    writeProject(projectCanonical(), { maxConcurrent: 1, unrelated: "keep" });
    const lock = projectCanonical() + ".writer";
    mkdirSync(lock);
    const original = readFileSync(projectCanonical());
    expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true })).toBe(false);
    expect(readFileSync(projectCanonical()).equals(original)).toBe(true);
    expect(existsSync(lock)).toBe(true);
    rmSync(lock, { recursive: true });
    expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true })).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toMatchObject({ maxConcurrent: 2, unrelated: "keep" });
    expect(existsSync(lock)).toBe(false);
  });

  it("injects write, close, fsync, and publish failures without leaving temp files or altering bytes", () => {
    writeProject(projectCanonical(), { maxConcurrent: 1 });
    const original = readFileSync(projectCanonical());
    const cases: Array<[keyof typeof fsHooks, () => Error]> = [
      ["writeFileSync", () => errno("EIO")],
      ["fsyncSync", () => errno("EIO")],
      ["closeSync", () => errno("EIO")],
      ["renameSync", () => errno("EPERM")],
    ];
    for (const [hook, error] of cases) {
      (fsHooks as any)[hook] = (actual: any, ...args: any[]) => {
        if (hook === "writeFileSync" && typeof args[0] === "number") throw error();
        if (hook === "closeSync" && !String(args[0]).includes("tmp")) {
          // Only inject on temp descriptor close (temp name not available on fd; inject once below).
        }
        if (hook === "closeSync") throw error();
        if (hook === "fsyncSync") throw error();
        if (hook === "renameSync") throw error();
        return (actual as any)[hook](...args);
      };
      expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true })).toBe(false);
      expect(readFileSync(projectCanonical()).equals(original)).toBe(true);
      expect(tempFiles(join(projectDir, ".pi"))).toEqual([]);
      expect(existsSync(projectCanonical() + ".writer")).toBe(false);
      (fsHooks as any)[hook] = null;
    }
  });

  it("injects first-create publish failure and cleans up temp files without creating canonical", () => {
    fsHooks.linkSync = () => { throw errno("EACCES"); };
    fsHooks.copyFileSync = () => { throw errno("EACCES"); };
    expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true })).toBe(false);
    expect(existsSync(projectCanonical())).toBe(false);
    expect(tempFiles(join(projectDir, ".pi"))).toEqual([]);
  });

  it("retries and re-merges over a concurrent first creator without losing its fields", () => {
    let raced = false;
    fsHooks.linkSync = (actual, _existing, target) => {
      if (!raced) {
        raced = true;
        actual.writeFileSync(String(target), JSON.stringify({ language: "en", subagentModel: "other/model", maxConcurrent: 9 }));
        throw errno("EEXIST");
      }
      return actual.linkSync(_existing, target);
    };

    expect(saveGlobalSetting("language", "zh")).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      language: "zh",
      subagentModel: "other/model",
      maxConcurrent: 9,
    });
    expect(existsSync(globalLegacy())).toBe(false);
  });

  it("full project saveAndEmitChanged reports persisted state and emits effective settings", () => {
    const emit = vi.fn();
    const toast = saveAndEmitChanged(
      { maxConcurrent: 4, language: "zh", computerUse: true },
      "Saved",
      emit,
      projectDir,
      { projectTrusted: true, settingId: "maxConcurrent" },
    );
    expect(toast).toEqual({ message: "Saved", level: "info" });
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({ maxConcurrent: 4 });
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { maxConcurrent: 4 },
      persisted: true,
    });

    const failEmit = vi.fn();
    const failToast = saveAndEmitChanged(
      { maxConcurrent: 5, language: "zh" },
      "保存失败示例",
      failEmit,
      projectDir,
      { projectTrusted: false, settingId: "maxConcurrent" },
    );
    expect(failToast.level).toBe("warning");
    expect(failEmit).toHaveBeenCalledWith("subagents:settings_changed", expect.objectContaining({ persisted: false }));
  });

  it("global saveAndEmitChanged writes only the edited global key and respects save failures", async () => {
    writeJson(globalCanonical(), { language: "en", maxConcurrent: 9 });
    const emit = vi.fn();
    const toast = saveAndEmitChanged(
      { language: "zh", maxConcurrent: 2, computerUse: true },
      "语言已设为 中文",
      emit,
      projectDir,
      { projectTrusted: true, settingId: "language" },
    );
    expect(toast).toEqual({ message: "语言已设为 中文", level: "info" });
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ language: "zh", maxConcurrent: 9 });
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);

    writeFileSync(globalCanonical(), "{broken");
    const { setLanguage, resetLanguage } = await import("../src/i18n.js");
    setLanguage("zh");
    try {
      const failToast = saveAndEmitChanged(
        { language: "zh", maxConcurrent: 9 },
        "语言已设为 中文",
        vi.fn(),
        projectDir,
        { settingId: "language" },
      );
      expect(failToast).toEqual({
        error: expect.any(String),
        message: "语言已设为 中文（仅本会话生效；持久化失败）",
        level: "warning",
      });
    } finally {
      resetLanguage();
    }
  });

  it("never writes or repurposes the legacy flat permissionMode through generic settings paths", () => {
    writeJson(globalCanonical(), { language: "en", permissionMode: "readOnly", marker: 1 });
    const before = readFileSync(globalCanonical(), "utf8");
    expect(saveGlobalSetting("permissionMode" as any, "yolo" as any)).toBe(false);
    expect(readFileSync(globalCanonical(), "utf8")).toBe(before);

    const emit = vi.fn();
    const toast = saveAndEmitChanged(
      { permissionMode: "yolo", language: "zh" },
      "Permission changed",
      emit,
      projectDir,
      { projectTrusted: true, settingId: "permissionMode" },
    );
    expect(toast.level).toBe("warning");
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", { settings: {}, persisted: false });
    expect(readFileSync(globalCanonical(), "utf8")).toBe(before);
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);

    // Unrelated global writes preserve the existing legacy field byte-for-byte;
    // they neither rewrite nor drop it, and the v2 writer remains separate.
    expect(saveGlobalSetting("language", "zh")).toBe(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      language: "zh",
      permissionMode: "readOnly",
      marker: 1,
    });

    // A file without the legacy key never receives one through either generic path.
    writeJson(globalCanonical(), { language: "en" });
    expect(saveGlobalSetting("permissionMode" as any, "standard" as any)).toBe(false);
    expect(saveAndEmitChanged(
      { permissionMode: "standard" },
      "Permission changed",
      vi.fn(),
      projectDir,
      { projectTrusted: true, settingId: "permissionMode" },
    ).level).toBe("warning");
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ language: "en" });
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);

    // Project scoping still filters the global-only legacy key.
    expect(saveSettings({ maxConcurrent: 2, permissionMode: "yolo" } as any, projectDir, { projectTrusted: true })).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({ maxConcurrent: 2 });
  });

  it("saves a project top-widget toggle through the trusted session cwd only", () => {
    writeJson(globalCanonical(), { maxConcurrent: 9 });
    const emit = vi.fn();
    const toast = saveAndEmitChanged(
      { showAgentTopWidget: false, language: "en", computerUse: false },
      "Agent top widget setting disabled",
      emit,
      projectDir,
      { projectTrusted: true, settingId: "showAgentTopWidget" },
    );
    expect(toast.level).toBe("info");
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({ showAgentTopWidget: false });
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ maxConcurrent: 9 });
  });

  it("narrow project saves update only the edited key and never materialize inherited global values", () => {
    writeJson(globalCanonical(), {
      maxConcurrent: 9,
      perAgentTokenLimit: 321,
      defaultJoinMode: "smart",
      language: "en",
    });
    writeProject(projectCanonical(), {
      maxConcurrent: 4,
      orchestrationMode: "crew",
      subagentModel: "project/model",
    });
    const emit = vi.fn();
    // Effective snapshot contains global-inherited JOIN/token values, but the
    // maxConcurrent edit must not copy them into the project file.
    const toast = saveAndEmitChanged(
      {
        maxConcurrent: 6,
        perAgentTokenLimit: 321,
        defaultJoinMode: "smart",
        language: "en",
        orchestrationMode: "crew",
        subagentModel: "project/model",
      },
      "Max concurrency set to 6",
      emit,
      projectDir,
      { projectTrusted: true, settingId: "maxConcurrent" },
    );
    expect(toast).toEqual({ message: "Max concurrency set to 6", level: "info" });
    const project = JSON.parse(readFileSync(projectCanonical(), "utf8"));
    expect(project).toEqual({
      maxConcurrent: 6,
      orchestrationMode: "crew",
      subagentModel: "project/model",
    });
    expect("defaultJoinMode" in project).toBe(false);
    expect("perAgentTokenLimit" in project).toBe(false);
    expect("language" in project).toBe(false);
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { maxConcurrent: 6 },
      persisted: true,
    });
    // Global file untouched.
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      maxConcurrent: 9,
      perAgentTokenLimit: 321,
      defaultJoinMode: "smart",
      language: "en",
    });
  });

  it("narrow successful save emits only the edited key, not stale disk limits", () => {
    writeJson(globalCanonical(), { maxConcurrent: 8, defaultMaxTurns: 9 });
    writeProject(projectCanonical(), { maxConcurrent: 4, defaultMaxTurns: 40 });
    const emit = vi.fn();
    const toast = saveAndEmitChanged(
      { maxConcurrent: 6, defaultMaxTurns: 2 },
      "Max concurrency set to 6",
      emit,
      projectDir,
      { projectTrusted: true, settingId: "maxConcurrent" },
    );
    expect(toast.level).toBe("info");
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { maxConcurrent: 6 },
      persisted: true,
    });

    writeJson(globalCanonical(), { computerUse: false, language: "en" });
    const failedGlobalEmit = vi.fn();
    const failedGlobal = saveAndEmitChanged(
      { computerUse: true },
      "Computer use enabled",
      failedGlobalEmit,
      projectDir,
      { settingId: "computerUse" },
    );
    expect(failedGlobal.level).toBe("info");
    expect(failedGlobalEmit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { computerUse: true },
      persisted: true,
    });
  });

  it("narrow JOIN project save replaces only defaultJoinMode and preserves legacy group sibling fields", () => {
    writeJson(globalCanonical(), { maxConcurrent: 9, defaultJoinMode: "smart" });
    writeProject(projectCanonical(), {
      maxConcurrent: 4,
      defaultJoinMode: "group",
      orchestrationMode: "crew",
    });
    const result = saveProjectSettingPatch(
      "coordination",
      { defaultJoinMode: "swarm", maxConcurrent: 9, orchestrationMode: "crew" },
      projectDir,
      { projectTrusted: true },
    );
    expect(result).toEqual({
      ok: true,
      settings: {
        maxConcurrent: 4,
        defaultJoinMode: "swarm",
        orchestrationMode: "crew",
      },
    });
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({
      maxConcurrent: 4,
      defaultJoinMode: "swarm",
      orchestrationMode: "crew",
    });
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      maxConcurrent: 9,
      defaultJoinMode: "smart",
    });
  });

  it("narrow project session-limit patches update only explicitly supplied keys", () => {
    writeProject(projectCanonical(), {
      maxConcurrent: 4,
      maxAgentsPerSession: 3,
      maxTotalTurnsPerSession: 30,
      orchestrationMode: "crew",
    });
    const clearedAgents = saveProjectSettingPatch(
      "sessionLimits",
      { maxAgentsPerSession: undefined },
      projectDir,
      { projectTrusted: true },
    );
    expect(clearedAgents.ok).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({
      maxConcurrent: 4,
      maxTotalTurnsPerSession: 30,
      orchestrationMode: "crew",
    });

    const explicitUnlimited = saveProjectSettingPatch(
      "sessionLimits",
      { maxTotalTurnsPerSession: 0 },
      projectDir,
      { projectTrusted: true },
    );
    expect(explicitUnlimited.ok).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({
      maxConcurrent: 4,
      maxTotalTurnsPerSession: 0,
      orchestrationMode: "crew",
    });

    // Omitting a key leaves the persisted sibling untouched (independent patch).
    const omitted = saveProjectSettingPatch(
      "sessionLimits",
      {},
      projectDir,
      { projectTrusted: true },
    );
    expect(omitted.ok).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({
      maxConcurrent: 4,
      maxTotalTurnsPerSession: 0,
      orchestrationMode: "crew",
    });
    expect(saveProjectSettingPatch("unknownSetting", { maxConcurrent: 9 }, projectDir, { projectTrusted: true }))
      .toEqual({ ok: false, reason: "unknown project setting" });
  });
});

describe("D1 captured limit notice tracker", () => {
  it("syncs baseline on loads and ignores missing keys, unrelated edits, and persisted failures consistently", async () => {
    const { createCapturedLimitNoticeTracker } = await import("../src/settings.js");
    const events: Array<{ event: string; payload: unknown }> = [];
    const messages: string[] = [];
    const tracker = createCapturedLimitNoticeTracker({
      emitEvent: (event, payload) => events.push({ event, payload }),
      sendMessage: (message) => messages.push(message),
    });

    tracker.syncBaseline({ defaultMaxTurns: 25 });
    expect(events).toEqual([]);
    // Missing key: not a change to unlimited.
    tracker.onSettingsChanged({ settings: { maxConcurrent: 4 } });
    tracker.onSettingsChanged({ settings: undefined });
    tracker.onSettingsChanged({ settings: { language: "zh", defaultMaxTurns: 25 } });
    expect(events).toEqual([]);
    // Same positive value.
    tracker.onSettingsChanged({ settings: { defaultMaxTurns: 25 } });
    expect(events).toEqual([]);
    // Explicit 0 = unlimited: one notice for next dispatch.
    tracker.onSettingsChanged({ settings: { defaultMaxTurns: 0 }, persisted: true });
    expect(events).toHaveLength(1);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("25");
    expect(messages[0]).toContain("unlimited");
    expect(messages[0]).toContain("next dispatch");
    // Replaying the same value is silent.
    tracker.onSettingsChanged({ settings: { defaultMaxTurns: 0 } });
    expect(events).toHaveLength(1);

    // Load/session switch resyncs baseline without notice.
    tracker.syncBaseline({ defaultMaxTurns: 50 });
    expect(events).toHaveLength(1);
    tracker.onSettingsChanged({ settings: { defaultMaxTurns: 50 } });
    expect(events).toHaveLength(1);
    // Missing key after load also leaves baseline alone.
    tracker.onSettingsChanged({ settings: { maxConcurrent: 2 } });
    expect(tracker.baseline()).toEqual({ defaultMaxTurns: 50 });
  });

  it("localizes the captured limit notice when language is zh", async () => {
    const { resetLanguage, setLanguage } = await import("../src/i18n.js");
    const { createCapturedLimitNoticeTracker } = await import("../src/settings.js");
    try {
      const messages: string[] = [];
      const tracker = createCapturedLimitNoticeTracker({
        emitEvent: () => {},
        sendMessage: (message) => messages.push(message),
      });
      tracker.syncBaseline({ defaultMaxTurns: 10 });
      setLanguage("zh");
      tracker.onSettingsChanged({ settings: { defaultMaxTurns: 0 } });
      expect(messages[0]).toContain("默认最大轮次");
      expect(messages[0]).toContain("下一次派发");
    } finally {
      resetLanguage();
    }
  });

  it("persistToastFor localizes the session-only suffix", async () => {
    const { persistToastFor } = await import("../src/settings.js");
    const { resetLanguage, setLanguage } = await import("../src/i18n.js");
    try {
      expect(persistToastFor("Saved", false)).toEqual({
        message: "Saved (session only; failed to persist)",
        level: "warning",
      });
      setLanguage("zh");
      expect(persistToastFor("已保存", false)).toEqual({
        message: "已保存（仅本会话生效；持久化失败）",
        level: "warning",
      });
    } finally {
      resetLanguage();
    }
  });
});
