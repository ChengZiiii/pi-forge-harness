/**
 * permission-settings tests — global permission mode persistence and the
 * bilingual Settings submenu (task 3.1).
 *
 * Isolation mirrors test/language-settings.test.ts: PI_CODING_AGENT_DIR points
 * at a per-test temp dir so global forgeharness.json reads/writes never touch
 * the real user config. permission-policy is mocked to observe teardown calls
 * without importing the real grant store.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", () => ({}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: vi.fn(() => globalDirAgentDir),
  defineTool: <T>(tool: { name: string } & T) => tool,
}));
vi.mock("../src/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../src/forge/permission-policy.js", () => ({
  clearSessionGrants: vi.fn(),
  invalidatePermissionGrants: vi.fn(),
}));

import { clearSessionGrants, invalidatePermissionGrants } from "../src/forge/permission-policy.js";
import {
  isPermissionMode,
  readPermissionMode,
  savePermissionMode,
  showPermissionModeMenu,
  type PermissionMode,
} from "../src/forge/permission-settings.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import { loadSettings, saveSettings } from "../src/settings.js";

let globalDirAgentDir: string;
let projectDir: string;
let originalAgentDirEnv: string | undefined;

const globalCanonical = () => join(globalDirAgentDir, "forgeharness.json");
const projectCanonical = () => join(projectDir, ".pi", "forgeharness.json");

beforeEach(() => {
  globalDirAgentDir = mkdtempSync(join(tmpdir(), "pi-perm-global-"));
  projectDir = mkdtempSync(join(tmpdir(), "pi-perm-project-"));
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = globalDirAgentDir;
  resetLanguage();
});

afterEach(() => {
  resetLanguage();
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  vi.clearAllMocks();
  rmSync(globalDirAgentDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function fakeCtx(projectTrusted = true) {
  const selections: Array<string | undefined> = [];
  const select = vi.fn(async () => selections.shift());
  const notify = vi.fn();
  const ctx = {
    cwd: projectDir,
    isProjectTrusted: () => projectTrusted,
    sessionManager: { getSessionId: () => "session-abc" },
    ui: { select, notify },
  };
  return {
    ctx,
    select,
    notify,
    /** Queue the next picker answers (undefined = cancel). */
    answer: (...choices: Array<string | undefined>) => selections.push(...choices),
  };
}

const optionLabel = (mode: PermissionMode, current: PermissionMode, zh = false): string => {
  const en: Record<PermissionMode, string> = {
    standard: "Standard — ask for every ordinary external access (default)",
    session: "Session trust — same scope is asked once per session",
    readOnly: "Auto-approve read-only — Forge external search may read sensitive files (as YOLO)",
    yolo: "YOLO — auto-approve Forge external search; may read sensitive files (as read-only)",
  };
  const zhText: Record<PermissionMode, string> = {
    standard: "标准 — 普通外部访问逐次询问（默认）",
    session: "会话信任 — 相同范围每次会话只问一次",
    readOnly: "自动批准只读操作 — Forge 外部搜索可能读取敏感文件（同 YOLO）",
    yolo: "YOLO — 自动批准 Forge 外部搜索；可能读取敏感文件（同自动只读）",
  };
  const marker = zh ? " ◀ 当前" : " ◀ current";
  return `${zh ? zhText[mode] : en[mode]}${mode === current ? marker : ""}`;
};

const clearLabel = (zh = false) =>
  zh
    ? "🧹 清除会话授权 — 撤销本会话已批准的全部授权"
    : "🧹 Clear session grants — revoke every approval granted in this session";

describe("permission mode persistence", () => {
  it("defaults to standard when the global file is missing, invalid, or the value is bogus", () => {
    expect(readPermissionMode()).toBe("standard");
    writeFileSync(globalCanonical(), "{broken");
    expect(readPermissionMode()).toBe("standard");
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "LITERAL_YOLO" }));
    expect(readPermissionMode()).toBe("standard");
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: 3 }));
    expect(readPermissionMode()).toBe("standard");
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session" }));
    expect(readPermissionMode()).toBe("session");
  });

  it("project files can never override the mode (global-only key)", () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session" }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectCanonical(), JSON.stringify({ permissionMode: "yolo", maxConcurrent: 4 }));
    const merged = loadSettings(projectDir, { projectTrusted: true });
    // The merged view carries only the global choice; the forged project
    // value is stripped by filterProjectRaw, never promoted.
    expect(merged.permissionMode).toBe("session");
    expect(readPermissionMode()).toBe("session");
  });

  it("savePermissionMode persists to the global file only and preserves unknown fields", () => {
    writeFileSync(globalCanonical(), JSON.stringify({ maxConcurrent: 8, subagentModel: "p/m", weirdField: { a: 1 } }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectCanonical(), JSON.stringify({ maxConcurrent: 2 }));
    const projectBefore = readFileSync(projectCanonical());

    for (const mode of ["session", "readOnly", "yolo", "standard"] as const) {
      expect(savePermissionMode(mode)).toBe(true);
      expect(readPermissionMode()).toBe(mode);
    }
    const written = JSON.parse(readFileSync(globalCanonical(), "utf8"));
    expect(written).toEqual({
      maxConcurrent: 8,
      subagentModel: "p/m",
      weirdField: { a: 1 },
      permissionMode: "standard",
    });
    expect(readFileSync(projectCanonical()).equals(projectBefore)).toBe(true);
  });

  it("rejects invalid mode values without writing", () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session", keep: true }));
    expect(isPermissionMode("yolo")).toBe(true);
    expect(isPermissionMode("YOLO")).toBe(false);
    expect(savePermissionMode("totally" as any)).toBe(false);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ permissionMode: "session", keep: true });
  });

  it("project saveSettings never writes the permissionMode key", () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    expect(saveSettings({ maxConcurrent: 3, permissionMode: "yolo" } as any, projectDir, { projectTrusted: true })).toBe(true);
    expect(JSON.parse(readFileSync(projectCanonical(), "utf8"))).toEqual({ maxConcurrent: 3 });
    expect(existsSync(globalCanonical())).toBe(false);
  });

  it("fails closed when the global file is corrupt (no write, mode unchanged)", () => {
    writeFileSync(globalCanonical(), "{broken");
    const before = readFileSync(globalCanonical());
    expect(savePermissionMode("yolo")).toBe(false);
    expect(readPermissionMode()).toBe("standard");
    expect(readFileSync(globalCanonical()).equals(before)).toBe(true);
  });
});

describe("showPermissionModeMenu", () => {
  it("renders four bilingual options with the current marker plus the clear entry", async () => {
    setLanguage("en");
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session" }));
    const h = fakeCtx();
    h.answer(undefined);

    await showPermissionModeMenu(h.ctx as any);

    expect(h.select).toHaveBeenCalledTimes(1);
    const [prompt, options] = h.select.mock.calls[0];
    expect(prompt).toContain("All projects and future sessions");
    expect(options).toHaveLength(5);
    expect(options).toContain(optionLabel("session", "session"));
    expect(options).toContain(optionLabel("standard", "session"));
    for (const mode of ["standard", "session", "readOnly", "yolo"] as const) {
      expect(options).toContain(optionLabel(mode, "session"));
    }
    expect(options).toContain(clearLabel());
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
  });

  it("readOnly and YOLO labels stay short, warn about sensitive files early, and disclose equal scope in English and Chinese", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "standard" }));

    setLanguage("en");
    const enMenu = fakeCtx();
    enMenu.answer(undefined);
    await showPermissionModeMenu(enMenu.ctx as any);
    const enOptions = enMenu.select.mock.calls[0][1] as string[];
    const enReadOnly = enOptions.find((label) => label.startsWith("Auto-approve read-only — "));
    const enYolo = enOptions.find((label) => label.startsWith("YOLO — "));
    for (const label of [enReadOnly, enYolo]) {
      expect(label).toContain("Forge external search");
      expect(label).toContain("may read sensitive files");
      expect(label).toMatch(/auto-approve/i);
      expect(label!.length).toBeLessThanOrEqual(85);
      expect(label!.indexOf("sensitive files")).toBeLessThan(label!.indexOf("(as "));
    }
    expect(enReadOnly).toContain("(as YOLO)");
    expect(enYolo).toContain("(as read-only)");
    expect(enReadOnly).toBe(optionLabel("readOnly", "standard"));
    expect(enYolo).toBe(optionLabel("yolo", "standard"));

    setLanguage("zh");
    const zhMenu = fakeCtx();
    zhMenu.answer(undefined);
    await showPermissionModeMenu(zhMenu.ctx as any);
    const zhOptions = zhMenu.select.mock.calls[0][1] as string[];
    const zhReadOnly = zhOptions.find((label) => label.startsWith("自动批准只读操作 — "));
    const zhYolo = zhOptions.find((label) => label.startsWith("YOLO — "));
    for (const label of [zhReadOnly, zhYolo]) {
      expect(label).toContain("Forge 外部搜索");
      expect(label).toContain("可能读取敏感文件");
      expect(label).toContain("自动批准");
      expect(label!.indexOf("敏感文件")).toBeLessThan(label!.indexOf("（同"));
    }
    expect(zhReadOnly).toContain("（同 YOLO）");
    expect(zhYolo).toContain("（同自动只读）");
    expect(zhReadOnly).toBe(optionLabel("readOnly", "standard", true));
    expect(zhYolo).toBe(optionLabel("yolo", "standard", true));
  });

  it("Chinese labels render with 中文 marker and scope note", async () => {
    setLanguage("zh");
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "readOnly" }));
    const h = fakeCtx();
    h.answer(undefined);

    await showPermissionModeMenu(h.ctx as any);

    const [prompt, options] = h.select.mock.calls[0];
    expect(prompt).toContain("影响所有项目及后续会话");
    expect(options).toContain(optionLabel("readOnly", "readOnly", true));
    expect(options).toContain(optionLabel("standard", "readOnly", true));
    expect(options).toContain(clearLabel(true));
  });

  it("switching modes saves, invalidates all grants, and shows the cross-project impact note", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "standard", keepMe: 1 }));
    const h = fakeCtx();
    h.answer(optionLabel("session", "standard"), undefined);

    await showPermissionModeMenu(h.ctx as any);

    expect(readPermissionMode()).toBe("session");
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ permissionMode: "session", keepMe: 1 });
    expect(invalidatePermissionGrants).toHaveBeenCalledTimes(1);
    expect(clearSessionGrants).not.toHaveBeenCalled();
    const [message, level] = h.notify.mock.calls.at(-1);
    expect(level).toBe("info");
    expect(message).toContain("Permission mode set to session");
    expect(message).toContain("all projects");
    expect(message).toContain("revoked");
  });

  it("clear entry calls clearSessionGrants with the host session id and keeps grants elsewhere untouched", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session" }));
    const h = fakeCtx();
    h.answer(clearLabel(), undefined);

    await showPermissionModeMenu(h.ctx as any);

    expect(clearSessionGrants).toHaveBeenCalledTimes(1);
    expect(clearSessionGrants).toHaveBeenCalledWith("session-abc");
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(readPermissionMode()).toBe("session");
    expect(h.notify).toHaveBeenCalledWith(
      "Session grants cleared; approvals in this session will be re-evaluated.",
      "info",
    );
  });

  it("clear entry without a session id warns and never fakes success", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "session" }));
    const h = fakeCtx();
    (h.ctx as any).sessionManager = undefined;
    h.answer(clearLabel(), undefined);

    await showPermissionModeMenu(h.ctx as any);

    expect(clearSessionGrants).not.toHaveBeenCalled();
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      "Cannot clear session grants: no active session id in this context.",
      "warning",
    );
  });

  it("cancel, unknown option, and re-selecting the current mode write nothing and emit no teardown", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "standard", keep: true }));
    const before = readFileSync(globalCanonical(), "utf8");

    const cancelled = fakeCtx();
    cancelled.answer(undefined);
    await showPermissionModeMenu(cancelled.ctx as any);
    expect(cancelled.select).toHaveBeenCalledTimes(1);
    expect(cancelled.notify).not.toHaveBeenCalled();

    const unknown = fakeCtx();
    unknown.answer("YOLO!!!", undefined);
    await showPermissionModeMenu(unknown.ctx as any);
    expect(unknown.notify).toHaveBeenCalledWith(
      "Invalid permission mode option — please select again.",
      "warning",
    );

    const same = fakeCtx();
    same.answer(optionLabel("standard", "standard"), undefined);
    await showPermissionModeMenu(same.ctx as any);
    expect(same.notify).toHaveBeenCalledWith("Permission mode already standard.", "info");

    expect(readFileSync(globalCanonical(), "utf8")).toBe(before);
    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(clearSessionGrants).not.toHaveBeenCalled();
  });

  it("a failed save keeps the old mode and grants, and warns", async () => {
    writeFileSync(globalCanonical(), "{broken");
    const h = fakeCtx();
    h.answer(optionLabel("yolo", "standard"), undefined);

    await showPermissionModeMenu(h.ctx as any);

    expect(invalidatePermissionGrants).not.toHaveBeenCalled();
    expect(readPermissionMode()).toBe("standard");
    const [message, level] = h.notify.mock.calls.at(-1);
    expect(level).toBe("warning");
    expect(message).toContain("Failed to persist permission mode yolo");
    expect(message).toContain("still standard");
    // The menu loops back for another pick before cancel.
    expect(h.select.mock.calls).toHaveLength(2);
  });

  it("loops: switch then clear then cancel, invalidating on the switch only", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "standard" }));
    const h = fakeCtx();
    h.answer(
      optionLabel("readOnly", "standard"),
      clearLabel(),
      undefined,
    );

    await showPermissionModeMenu(h.ctx as any);

    expect(readPermissionMode()).toBe("readOnly");
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ permissionMode: "readOnly" });
    expect(invalidatePermissionGrants).toHaveBeenCalledTimes(1);
    expect(clearSessionGrants).toHaveBeenCalledWith("session-abc");
    expect(h.select).toHaveBeenCalledTimes(3);
  });

  it("re-reads the current mode each loop iteration (stale marker refresh)", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ permissionMode: "standard" }));
    const h = fakeCtx();
    h.answer(optionLabel("session", "standard"), optionLabel("yolo", "session"), undefined);

    await showPermissionModeMenu(h.ctx as any);

    const first = h.select.mock.calls[0][1] as string[];
    const second = h.select.mock.calls[1][1] as string[];
    expect(first).toContain(optionLabel("standard", "standard"));
    expect(first).not.toContain(optionLabel("session", "session"));
    expect(second).toContain(optionLabel("session", "session"));
    expect(second).not.toContain(optionLabel("standard", "standard"));
    expect(readPermissionMode()).toBe("yolo");
    expect(invalidatePermissionGrants).toHaveBeenCalledTimes(2);
  });
});
