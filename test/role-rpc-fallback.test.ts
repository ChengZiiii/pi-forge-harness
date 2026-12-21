import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import { createScriptedCtx, makeRoleTestEnv } from "./role-test-helpers.js";
import { runChecklist, runPermissionPicker, runToolsPicker } from "../src/ui/role-multiselect.js";
import { createPreviewModel, showRolePreview } from "../src/ui/role-preview.js";
import { buildRoleRows, createRolePoolState, loadRolePoolSnapshot, showRolePoolComponent } from "../src/ui/role-pool.js";
import { createNewRoleDraft, setDraftField } from "../src/forge/pool/role-draft.js";
import {
  previewAndSubmitDraft,
  previewAndSubmitFilePlan,
  showConflictRecovery,
} from "../src/ui/role-operations.js";
import { runRoleConfigurator, runRolePool } from "../src/ui/role-config-ui.js";
import { rolePath } from "./role-test-helpers.js";
import { existsSync } from "node:fs";

function makeRpcCtx(env: any, custom: "missing" | "undefined" | "throw" | "hang" = "hang") {
  const ctx = createScriptedCtx({ env });
  (ctx as any).mode = "rpc";
  const calls = { custom: 0 };
  if (custom === "missing") {
    delete ctx.ui.custom;
  } else {
    ctx.ui.custom = vi.fn(async () => {
      calls.custom++;
      if (custom === "undefined") return undefined;
      if (custom === "throw") throw new Error("custom must not run in RPC");
      return await new Promise(() => {});
    });
  }
  return { ctx, calls };
}

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not return promptly`)), 250);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function previewModel() {
  return createPreviewModel({
    operation: "create",
    roleName: "demo",
    targetLabel: "Project (.pi/agents/)",
    summaryLines: ["Summary"],
    newContent: "---\nname: demo\ndescription: demo\n---\nBody\n",
    canSave: true,
    requiresUnverifiedConfirm: false,
    blockingErrors: [],
    warnings: [],
    fingerprint: "fp",
  });
}

function readRoleFile2(env: any, name: string): string {
  return readFileSync(rolePath(env, "project", name), "utf8");
}

describe("RPC role surfaces never call custom components and preserve drafts", () => {
  beforeEach(() => {
    resetLanguage();
  });

  it("shows a standard Role Pool select in RPC and maps rows by key regardless of custom behavior", async () => {
    const t = makeRoleTestEnv();
    try {
      const snapshot = await loadRolePoolSnapshot(t.env);
      const rows = buildRoleRows(snapshot, createRolePoolState());
      expect(rows.length).toBeGreaterThanOrEqual(4);
      const label = rows.map(row => `${row.name} [${row.scopeLabel} · ${row.statusLabel}] — ${row.description}`)
        .find(entry => entry.startsWith("general-purpose "))!;
      for (const mode of ["missing", "undefined", "throw", "hang"] as const) {
        const { ctx, calls } = makeRpcCtx(t.env, mode);
        ctx.answer("select", label);
        const action = await bounded(
          showRolePoolComponent(ctx as any, {
            rows,
            state: createRolePoolState(),
            snapshot,
            title: "Role Pool",
          }),
          `pool select (${mode})`,
        );
        expect(action?.action).toBe("open");
        if (action?.action === "open") {
          expect(rows.find(row => row.key === action.key)?.name).toBe("general-purpose");
        }
        expect(calls.custom).toBe(0);
        expect(ctx._calls.select).toHaveLength(1);
        expect(ctx._calls.select[0].title).toBe(`Role Pool (${rows.length})`);
        expect(ctx._calls.select[0].options.every(option => !option.includes("legend"))).toBe(true);

        ctx.answer("select", undefined);
        const back = await bounded(
          showRolePoolComponent(ctx as any, { rows, state: createRolePoolState(), snapshot }),
          `pool cancel (${mode})`,
        );
        expect(back).toEqual({ action: "back" });
        expect(calls.custom).toBe(0);
      }
    } finally {
      t.cleanup();
    }
  });

  it("runs the RPC pool loop with standard select only and zero writes/model calls", async () => {
    const t = makeRoleTestEnv();
    try {
      const { ctx, calls } = makeRpcCtx(t.env, "hang");
      ctx.answer("select", undefined);
      await bounded(runRolePool(ctx as any, undefined, { resolveEnv: () => t.env }), "runRolePool RPC");
      expect(calls.custom).toBe(0);
      expect(ctx._calls.select).toHaveLength(1);
      expect(ctx._calls.select[0].title).toMatch(/^Role Pool \(\d+\)$/);
      expect(ctx._calls.select[0].options.some(option => option.includes("general-purpose"))).toBe(true);
      expect(existsSync(t.env.projectAgentsDir)).toBe(false);
      expect(existsSync(t.env.globalAgentsDir)).toBe(false);
      expect(ctx._calls.notify).toEqual([]);
    } finally {
      t.cleanup();
    }
  });

  it("guards multi-select, full preview, draft/file submission, and conflict recovery in RPC", async () => {
    const t = makeRoleTestEnv();
    try {
      const { ctx, calls } = makeRpcCtx(t.env, "hang");
      // The three still-restricted custom components keep returning undefined
      // through the native-TUI-only guard, with warning notifications intact.
      expect(await bounded(runChecklist(ctx as any, {
        title: "Pick tools",
        items: [{ key: "read", label: "read", checked: false }, { key: "bash", label: "bash", checked: true }],
      }), "runChecklist")).toBeUndefined();
      expect(await bounded(runToolsPicker(ctx as any, { mode: "selected", names: ["read"] }), "runToolsPicker")).toBeUndefined();
      const initialPermission = { mode: "selected" as const, names: ["s1"] };
      expect(await bounded(runPermissionPicker(ctx as any, {
        field: "skills",
        initial: initialPermission,
        discovered: ["s1", "s2"],
      }), "runPermissionPicker")).toBeUndefined();
      expect(initialPermission).toEqual({ mode: "selected", names: ["s1"] });
      expect(ctx._calls.notify).toHaveLength(3);
      for (const note of ctx._calls.notify) {
        expect(note.level).toBe("warning");
        expect(note.message).toMatch(/native TUI|non-terminal/);
        expect(note.message).toContain("Returned without changes.");
      }

      // Full preview/save confirmation now uses the standard select fallback in
      // RPC (explicit confirmation preserved, custom components never invoked).
      ctx.answer("select", undefined); // Esc on preview: cancel, zero writes
      const previewResult = await bounded(showRolePreview(ctx as any, previewModel()), "showRolePreview");
      expect(previewResult).toBeUndefined();
      expect(calls.custom).toBe(0);
      expect(ctx._calls.select[0]?.title).toContain("Preview — confirm before save");
      expect(ctx._calls.select[0]?.options).toContain("Back to editor");

      const draft = setDraftField(createNewRoleDraft(t.env, "project", "demo-rpc"), "description", "RPC draft preview").draft;
      const currentEnv = vi.fn(() => t.env);
      ctx.answer("select", undefined); // Esc on preview: cancel, no writes
      const draftResult = await bounded(
        previewAndSubmitDraft({ ctx: ctx as any, draft, currentEnv }),
        "previewAndSubmitDraft",
      );
      expect(draftResult).toEqual({ draft });
      expect(draftResult.draft).toBe(draft);
      expect(currentEnv).toHaveBeenCalled();
      expect(calls.custom).toBe(0);
      expect(ctx._calls.select.at(-1)?.title).toContain("Preview — confirm before save");
      expect(ctx._calls.select.at(-1)?.options).toContain("Confirm save");
      expect(existsSync(rolePath(t.env, "project", "demo-rpc"))).toBe(false);

      currentEnv.mockClear();
      const fileResult = await bounded(
        previewAndSubmitFilePlan({
          ctx: ctx as any,
          plan: { preview: previewModel(), fingerprint: "fp" } as any,
          currentEnv,
        }),
        "previewAndSubmitFilePlan",
      );
      expect(fileResult).toBeUndefined();
      expect(currentEnv).not.toHaveBeenCalled();
      // Fourth notification: still-restricted file-plan preview guard.
      expect(ctx._calls.notify).toHaveLength(4);
      const fileNote = ctx._calls.notify[3];
      expect(fileNote?.level).toBe("warning");
      expect(fileNote?.message).toMatch(/native TUI|non-terminal/);
      expect(fileNote?.message).toContain("Role file operation preview and confirmation");
      expect(fileNote?.message).toContain("Returned without changes.");

      const conflict = await bounded(
        showConflictRecovery({ ctx: ctx as any, draft, error: new Error("changed on disk") }),
        "showConflictRecovery",
      );
      expect(conflict).toEqual({ action: "back", draft });
      expect(conflict.draft).toBe(draft);
      expect(ctx._calls.select.slice(2)).toEqual([]);
      expect(calls.custom).toBe(0);
      // Fifth notification: still-restricted conflict diff/recovery guard.
      expect(ctx._calls.notify).toHaveLength(5);
      const conflictNote = ctx._calls.notify[4];
      expect(conflictNote?.level).toBe("warning");
      expect(conflictNote?.message).toMatch(/native TUI|non-terminal/);
      expect(conflictNote?.message).toContain("Conflict diff review and recovery");
      expect(conflictNote?.message).toContain("Returned without changes.");
    } finally {
      t.cleanup();
    }
  });

  it("allows standard RPC configuration fields and preserves the draft when preview is cancelled", async () => {
    const t = makeRoleTestEnv();
    try {
      const { ctx, calls } = makeRpcCtx(t.env, "hang");
      const draft = createNewRoleDraft(t.env, "project", "rpc-demo");
      let previewAttempts = 0;
      let dirtyPrompts = 0;
      let configStep = 0;
      ctx.ui.select = vi.fn(async (title: string, options: string[]) => {
        ctx._calls.select.push({ title, options: [...options] });
        if (configStep === 0 && options.some(option => option.startsWith("Identity · Description"))) {
          configStep = 1;
          return options.find(option => option.startsWith("Identity · Description"))!;
        }
        if (configStep === 1 && options.includes("Preview & save")) {
          configStep = 2;
          previewAttempts++;
          return "Preview & save";
        }
        if (options.includes("Back to editor")) {
          // RPC preview dialog: choose Back to editor (cancel without writing).
          return "Back to editor";
        }
        if (options.includes("Discard changes (zero writes, reload later)")) {
          dirtyPrompts++;
          return "Discard changes (zero writes, reload later)";
        }
        return undefined;
      });
      ctx.answer("input", "RPC description");
      const exit = await bounded(
        runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env }),
        "runRoleConfigurator RPC",
      );
      expect(exit).toEqual({ action: "discard" });
      expect(previewAttempts).toBe(1);
      expect(dirtyPrompts).toBe(1);
      expect(calls.custom).toBe(0);
      expect(ctx._calls.input.some(entry => entry.title.startsWith("Description"))).toBe(true);
      expect(ctx._calls.select.some(entry => entry.title.includes("Preview — confirm before save"))).toBe(true);
      expect(ctx._calls.notify.some(note => /RPC\/non-terminal host/.test(note.message))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "rpc-demo"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("saves through the RPC preview confirm with an explicit selection and reloads the role", async () => {
    const t = makeRoleTestEnv();
    try {
      const { ctx, calls } = makeRpcCtx(t.env, "hang");
      const draft = createNewRoleDraft(t.env, "project", "rpc-save");
      let confirmed = false;
      let step = 0;
      let selectCalls = 0;
      ctx.ui.select = vi.fn(async (title: string, options: string[]) => {
        ctx._calls.select.push({ title, options: [...options] });
        selectCalls++;
        if (selectCalls > 20) throw new Error("select loop did not terminate");
        if (step === 0 && options.some(option => option.startsWith("Identity · Description"))) {
          step = 1;
          return options.find(option => option.startsWith("Identity · Description"))!;
        }
        if (step === 1 && options.includes("Preview & save")) {
          step = 2;
          return "Preview & save";
        }
        if (step === 2 && title.includes("Preview — confirm before save") && options.includes("Confirm save")) {
          step = 3;
          confirmed = true;
          return "Confirm save";
        }
        if (step === 3 && options.includes("Back to Role Pool")) {
          step = 4;
          return "Back to Role Pool";
        }
        return undefined;
      });
      ctx.answer("input", "RPC saved description");
      const exit = await bounded(
        runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env }),
        "runRoleConfigurator RPC save",
      );
      expect(exit).toEqual({ action: "back" });
      expect(confirmed).toBe(true);
      expect(calls.custom).toBe(0);
      const saved = readRoleFile2(t.env, "rpc-save");
      expect(saved).toContain("RPC saved description");
    } finally {
      t.cleanup();
    }
  });

  it("localizes the RPC preview fallback in Chinese", async () => {
    const t = makeRoleTestEnv();
    try {
      setLanguage("zh");
      const { ctx, calls } = makeRpcCtx(t.env, "hang");
      ctx.answer("select", undefined);
      const result = await bounded(showRolePreview(ctx as any, previewModel()), "showRolePreview");
      expect(result).toBeUndefined();
      expect(calls.custom).toBe(0);
      expect(ctx._calls.select[0]?.title).toContain("预览 — 保存前确认");
      expect(ctx._calls.select[0]?.options).toContain("返回编辑器");
    } finally {
      resetLanguage();
      t.cleanup();
    }
  });
});
