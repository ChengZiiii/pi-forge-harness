import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import { createScriptedCtx, makeRoleTestEnv } from "./role-test-helpers.js";
import { runChecklist, runPermissionPicker, runToolsPicker } from "../src/ui/role-multiselect.js";
import { createPreviewModel, showRolePreview } from "../src/ui/role-preview.js";
import { buildRoleRows, createRolePoolState, loadRolePoolSnapshot, showRolePoolComponent } from "../src/ui/role-pool.js";
import { createNewRoleDraft } from "../src/forge/pool/role-draft.js";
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

      expect(await bounded(showRolePreview(ctx as any, previewModel()), "showRolePreview")).toBeUndefined();
      expect(calls.custom).toBe(0);
      expect(ctx._calls.select).toEqual([]);
      expect(ctx._calls.notify.length).toBe(4);
      for (const note of ctx._calls.notify) {
        expect(note.level).toBe("warning");
        expect(note.message).toMatch(/native TUI|non-terminal/);
        expect(note.message).toContain("Returned without changes.");
      }

      const draft = createNewRoleDraft(t.env, "project", "demo-rpc");
      const currentEnv = vi.fn(() => t.env);
      const draftResult = await bounded(
        previewAndSubmitDraft({ ctx: ctx as any, draft, currentEnv }),
        "previewAndSubmitDraft",
      );
      expect(draftResult).toEqual({ draft });
      expect(draftResult.draft).toBe(draft);
      expect(currentEnv).not.toHaveBeenCalled();
      expect(calls.custom).toBe(0);
      expect(existsSync(rolePath(t.env, "project", "demo-rpc"))).toBe(false);
      const draftNote = ctx._calls.notify[4];
      expect(draftNote?.message).toContain("Role save preview and confirmation");
      expect(draftNote?.message).toContain("Returned without changes.");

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
      expect(ctx._calls.notify[5]?.message).toContain("Role file operation preview and confirmation");

      const conflict = await bounded(
        showConflictRecovery({ ctx: ctx as any, draft, error: new Error("changed on disk") }),
        "showConflictRecovery",
      );
      expect(conflict).toEqual({ action: "back", draft });
      expect(conflict.draft).toBe(draft);
      expect(ctx._calls.select).toEqual([]);
      expect(calls.custom).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  it("allows standard RPC configuration fields and blocks the custom save preview without writing", async () => {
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
      expect(ctx._calls.notify.some(note => /RPC\/non-terminal host/.test(note.message))).toBe(true);
      expect(ctx._calls.notify.some(note => /Role save preview and confirmation/.test(note.message))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "rpc-demo"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("localizes RPC fallback warnings in Chinese", async () => {
    const t = makeRoleTestEnv();
    try {
      setLanguage("zh");
      const { ctx, calls } = makeRpcCtx(t.env, "hang");
      expect(await bounded(showRolePreview(ctx as any, previewModel()), "showRolePreview")).toBeUndefined();
      expect(calls.custom).toBe(0);
      expect(ctx._calls.notify[0]?.message).toContain("需要原生 TUI");
      expect(ctx._calls.notify[0]?.message).toContain("已返回且未修改");
      const draft = createNewRoleDraft(t.env, "project", "zh-rpc");
      const result = await bounded(
        previewAndSubmitDraft({ ctx: ctx as any, draft, currentEnv: () => t.env }),
        "previewAndSubmitDraft",
      );
      expect(result).toEqual({ draft });
      expect(ctx._calls.notify[1]?.message).toContain("角色保存预览与确认");
      expect(ctx._calls.notify[1]?.message).toContain("已返回且未修改");
      expect(existsSync(rolePath(t.env, "project", "zh-rpc"))).toBe(false);
    } finally {
      resetLanguage();
      t.cleanup();
    }
  });
});
