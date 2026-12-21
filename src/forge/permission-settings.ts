/**
 * permission-settings.ts — user-facing write side of the global permission mode.
 *
 * Read side lives in permission-mode.ts (fail-closed; used by permission-policy
 * for automatic approvals). This module owns:
 * - saving the mode to the user-level forgeharness.json with the same atomic,
 *   unknown-field-preserving patch pipeline as every other global setting;
 * - the bilingual /agents → Settings submenu (mode picker with impact notes
 *   plus a clear-session-grants entry);
 * - grant lifecycle on mode change: invalidatePermissionGrants() after a
 *   successful save, clearSessionGrants(sessionId) from the clear entry.
 *
 * The mode is global-only: project files and model input can never override it
 * (filterProjectRaw strips the key), and an invalid stored value falls back to
 * standard on read without being repaired on disk.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../i18n.js";
import { saveGlobalSetting } from "../settings.js";
import {
  clearSessionGrants as policyClearSessionGrants,
  invalidatePermissionGrants as policyInvalidatePermissionGrants,
} from "./permission-policy.js";
import { readPermissionMode, type PermissionMode } from "./permission-mode.js";

export { readPermissionMode, type PermissionMode };

export const PERMISSION_MODES = ["standard", "session", "readOnly", "yolo"] as const satisfies readonly PermissionMode[];

/** Validate a candidate mode value; anything else means standard. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "standard" || value === "session" || value === "readOnly" || value === "yolo";
}

/**
 * Persist one permission mode in the global settings file. Only the mode is
 * stored — never granted paths. Returns false when persistence failed, in
 * which case callers must not invalidate grants (the effective mode is
 * unchanged).
 */
export function savePermissionMode(mode: PermissionMode): boolean {
  if (!isPermissionMode(mode)) return false;
  if (!saveGlobalSetting("permissionMode", mode)) return false;
  // The save must actually be in force before grants are torn down.
  return readPermissionMode() === mode;
}

/**
 * Bilingual mode options with the per-mode impact note shown on the picker
 * itself (design decision 2: explain cross-project impact before switching).
 */
const MODE_OPTIONS: ReadonlyArray<{
  mode: PermissionMode;
  en: string;
  zh: string;
}> = [
  {
    mode: "standard",
    en: "Standard — ask for every ordinary external access (default)",
    zh: "标准 — 普通外部访问逐次询问（默认）",
  },
  {
    mode: "session",
    en: "Session trust — same scope is asked once per session",
    zh: "会话信任 — 相同范围每次会话只问一次",
  },
  {
    mode: "readOnly",
    en: "Auto-approve read-only — Forge external search may read sensitive files (as YOLO)",
    zh: "自动批准只读操作 — Forge 外部搜索可能读取敏感文件（同 YOLO）",
  },
  {
    mode: "yolo",
    en: "YOLO — auto-approve Forge external search; may read sensitive files (as read-only)",
    zh: "YOLO — 自动批准 Forge 外部搜索；可能读取敏感文件（同自动只读）",
  },
];

const MODE_SCOPE_NOTE_EN =
  "Applies to all projects and future sessions; existing grants are revoked on switch; " +
  "does not replace background-run confirmations or client approvals.";
const MODE_SCOPE_NOTE_ZH =
  "作用于所有项目和后续会话；切换时撤销既有授权；不替代后台执行确认或客户端审批。";

/** Choice labels shown by the picker, with the current-mode marker. */
function optionLabels(current: PermissionMode): Array<{ label: string; mode: PermissionMode }> {
  return MODE_OPTIONS.map(({ mode, en, zh }) => ({
    mode,
    label: t(
      `${en}${mode === current ? " ◀ current" : ""}`,
      `${zh}${mode === current ? " ◀ 当前" : ""}`,
    ),
  }));
}

type MenuCtx = Pick<ExtensionCommandContext, "sessionManager"> & {
  ui: Pick<ExtensionCommandContext["ui"], "select" | "notify">;
};

/** Session id for grant teardown; absent in some host contexts (e.g. print mode). */
function currentSessionId(ctx: MenuCtx): string | undefined {
  try {
    const id = ctx.sessionManager?.getSessionId();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * /agents → Settings → Permission mode submenu.
 *
 * Loop semantics mirror the coordination and compression submenus: cancel
 * exits, an unknown option warns without mutating, re-selecting the current
 * mode is a no-op, and a successful save invalidates every session grant
 * (design decision 2: switching clears authorizations and cancels pending
 * old approvals). A failed save leaves the effective mode and grants
 * unchanged.
 */
export async function showPermissionModeMenu(ctx: MenuCtx): Promise<void> {
  while (true) {
    const current = readPermissionMode();
    const options = optionLabels(current);
    const byLabel = new Map(options.map((option) => [option.label, option.mode]));
    const clearLabel = t(
      "🧹 Clear session grants — revoke every approval granted in this session",
      "🧹 清除会话授权 — 撤销本会话已批准的全部授权",
    );
    const value = await ctx.ui.select(
      t("Permission mode · All projects and future sessions · Switching revokes grants", "权限模式 · 影响所有项目及后续会话 · 切换即撤销既有授权"),
      [...options.map((option) => option.label), clearLabel],
    );
    if (!value) return;

    if (value === clearLabel) {
      const sessionId = currentSessionId(ctx);
      if (!sessionId) {
        ctx.ui.notify(
          t(
            "Cannot clear session grants: no active session id in this context.",
            "无法清除会话授权：当前上下文没有活动会话 ID。",
          ),
          "warning",
        );
        continue;
      }
      policyClearSessionGrants(sessionId);
      ctx.ui.notify(
        t(
          "Session grants cleared; approvals in this session will be re-evaluated.",
          "已清除会话授权；本会话的批准将重新评估。",
        ),
        "info",
      );
      continue;
    }

    const mode = byLabel.get(value);
    if (!mode) {
      ctx.ui.notify(
        t("Invalid permission mode option — please select again.", "无效的权限模式选项，请重新选择。"),
        "warning",
      );
      continue;
    }
    if (mode === current) {
      ctx.ui.notify(
        t(`Permission mode already ${mode}.`, `权限模式已经是 ${mode}。`),
        "info",
      );
      continue;
    }

    if (!savePermissionMode(mode)) {
      // Persist failed (or the read-back disagrees): the effective mode is
      // unchanged, grants stay valid.
      ctx.ui.notify(
        t(
          `Failed to persist permission mode ${mode}; still ${readPermissionMode()}.`,
          `权限模式 ${mode} 保存失败；当前仍为 ${readPermissionMode()}。`,
        ),
        "warning",
      );
      continue;
    }
    // Mode saved: previously granted approvals must not survive the switch.
    // Under automatic modes this does not make the next access ask again —
    // the new mode decides; it only prevents old grants from carrying over.
    policyInvalidatePermissionGrants();
    ctx.ui.notify(
      t(
        `Permission mode set to ${mode}. ${MODE_SCOPE_NOTE_EN}`,
        `权限模式已设为 ${mode}。${MODE_SCOPE_NOTE_ZH}`,
      ),
      "info",
    );
  }
}
