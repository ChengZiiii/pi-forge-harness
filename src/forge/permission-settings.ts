/**
 * permission-settings.ts — user-facing write side of the three-layer
 * permission model (redesign-permission-modes).
 *
 * Scopes: in-memory session override > trusted-project override > global
 * default > built-in standard. Project overrides live only in the user-global
 * `permission` v2 section keyed by canonical project path (see settings.ts and
 * permission-mode.ts); repo files can never grant a mode and untrusted
 * projects never read or write project settings.
 *
 * This module owns:
 * - saving the global default (v2 `permission.global`) with read-back
 *   verification, preserving unknown fields;
 * - saving a trusted-project override (`permission.projects[canonical]`), or
 *   clearing it to restore inheritance;
 * - the session-only override and session approval-memory toggle (never
 *   persisted);
 * - the bilingual /agents → Settings submenu showing effective mode, source
 *   and every scope's selection;
 * - grant lifecycle: mode change revokes cached grants; clearing approvals
 *   keeps the session override/memory switch.
 *
 * The legacy flat `permissionMode` key is read for migration in
 * permission-mode.ts but never written by this module.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getLanguage, t } from "../i18n.js";
import { activePreferences } from "./preference-binding.js";
import { currentTrust } from "../current-trust.js";
import { canonicalClaimPath } from "./ledger.js";
import {
  readGlobalPermissionSection,
  saveGlobalPermissionSection,
  type ForgePermissionSection,
} from "../settings.js";
import {
  clearSessionApprovals as policyClearSessionApprovals,
  clearSessionOrdinaryGrants as policyClearSessionOrdinaryGrants,
  invalidatePermissionGrants as policyInvalidatePermissionGrants,
} from "./permission-policy.js";
import {
  currentRootTrust,
  getSessionPermissionOverride,
  permissionFileRevisionForWrite,
  invalidateInheritedPermissionEpochs,
  invalidateProjectPermissionEpochs,
  resolvePermission,
  setSessionApprovalMemory,
  setSessionPermissionOverride,
  type PermissionMode,
  type ResolvedPermission,
} from "./permission-mode.js";

export { resolvePermission, type PermissionMode, type ResolvedPermission };

export const PERMISSION_MODES = ["standard", "readOnly", "yolo"] as const satisfies readonly PermissionMode[];

/** Validate a candidate new-model mode value; anything else is rejected. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "standard" || value === "readOnly" || value === "yolo";
}

function currentProjectKey(project: string | undefined): string | undefined {
  if (typeof project !== "string" || !project.trim()) return undefined;
  try {
    return canonicalClaimPath(project);
  } catch {
    return undefined;
  }
}

function baseSection(current: ForgePermissionSection | undefined): ForgePermissionSection {
  const next: ForgePermissionSection = { version: 2 };
  if (current?.global !== undefined) next.global = current.global;
  if (current?.projects && Object.keys(current.projects).length > 0) {
    next.projects = { ...current.projects };
  }
  return next;
}

/**
 * Persist the global default in the v2 permission section. Never writes the
 * legacy flat key. Returns false when the write fails or the read-back does
 * not match (callers must keep the old effective value and grants).
 */
export function saveGlobalPermissionMode(mode: PermissionMode | undefined): boolean {
  if (mode !== undefined && !isPermissionMode(mode)) return false;
  const preWriteRevision = permissionFileRevisionForWrite();
  const next = baseSection(readGlobalPermissionSection());
  next.global = mode;
  if (!saveGlobalPermissionSection(next)) return false;
  invalidateInheritedPermissionEpochs(preWriteRevision);
  return readGlobalPermissionSection()?.global === mode;
}

/**
 * Persist (or clear, with `undefined`) a trusted-project override in the v2
 * permission section keyed by canonical project path. Untrusted projects can
 * never write project settings.
 */
export function saveProjectPermissionMode(project: string, mode: PermissionMode | undefined, ctx?: MenuCtx): boolean {
  const key = currentProjectKey(project);
  if (!key || (ctx ? currentProjectKey(ctx.cwd) !== key || !projectTrusted(ctx, key) : !currentRootTrust(key))) return false;
  if (mode !== undefined && !isPermissionMode(mode)) return false;
  const preWriteRevision = permissionFileRevisionForWrite();
  const current = readGlobalPermissionSection();
  if (mode === undefined && !current?.projects?.[key]) return true;
  const next = baseSection(current);
  const projects: Record<string, { mode: PermissionMode }> = { ...(next.projects ?? {}) };
  if (mode === undefined) delete projects[key];
  else projects[key] = { mode };
  if (Object.keys(projects).length > 0) next.projects = projects;
  else delete next.projects;
  if (!saveGlobalPermissionSection(next, key)) return false;
  invalidateProjectPermissionEpochs(project, preWriteRevision);
  const readBack = readGlobalPermissionSection();
  if (!readBack) return false;
  const stored = readBack.projects?.[key]?.mode;
  return mode === undefined ? stored === undefined : stored === mode;
}

const MODE_TEXT: Record<PermissionMode, { en: string; zh: string }> = {
  standard: { en: "standard", zh: "标准" },
  readOnly: { en: "auto-approve read-only", zh: "自动批准只读" },
  yolo: { en: "YOLO", zh: "YOLO" },
};

const SOURCE_TEXT: Record<ResolvedPermission["source"], { en: string; zh: string }> = {
  runtime: { en: "headless runtime", zh: "无头运行时" },
  session: { en: "current session", zh: "当前会话" },
  project: { en: "trusted project", zh: "可信项目" },
  global: { en: "global default", zh: "全局默认" },
  default: { en: "built-in standard", zh: "内置标准" },
};

function modeText(mode: PermissionMode, zh = false): string {
  return zh ? MODE_TEXT[mode].zh : MODE_TEXT[mode].en;
}

/** Display value of one scope without current markers. */
function layerValue(
  kind: "session" | "project" | "global",
  mode: PermissionMode | undefined,
  zh = false,
): string {
  if (mode !== undefined) return modeText(mode, zh);
  if (kind === "global") return zh ? "标准（默认）" : "standard (default)";
  return zh ? "继承" : "inherit";
}

function marker(current: boolean, zh: boolean): string {
  return current ? (zh ? " ◀ 当前" : " ◀ current") : "";
}

type MenuCtx = Pick<ExtensionCommandContext, "sessionManager"> & {
  cwd?: string;
  isProjectTrusted?: () => boolean;
  ui: Pick<ExtensionCommandContext["ui"], "select" | "notify">;
};

/** Session id for session-only state; absent in some host contexts (e.g. print mode). */
function currentSessionId(ctx: MenuCtx): string | undefined {
  try {
    const id = ctx.sessionManager?.getSessionId();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

function projectTrusted(ctx: MenuCtx, key: string | undefined): boolean {
  return !!key && currentTrust(ctx as ExtensionCommandContext);
}

const INHERIT_SESSION_LABEL_EN = "Restore inheritance (clear session override)";
const INHERIT_PROJECT_LABEL_EN = "Restore inheritance (use global default)";
const INHERIT_SESSION_LABEL_ZH = "恢复继承（清除会话覆盖）";
const INHERIT_PROJECT_LABEL_ZH = "恢复继承（使用全局默认）";

function layerOptionLabels(
  kind: "session" | "project" | "global",
  current: PermissionMode | undefined,
  zh = false,
): Array<{ label: string; mode: PermissionMode | "inherit" }> {
  const options: Array<{ label: string; mode: PermissionMode | "inherit" }> = PERMISSION_MODES.map(mode => ({
    mode,
    label: `${modeText(mode, zh)}${marker(current === mode, zh)}`,
  }));
  {
    const inheritLabel = kind === "session"
      ? (zh ? INHERIT_SESSION_LABEL_ZH : INHERIT_SESSION_LABEL_EN)
      : kind === "project" ? (zh ? INHERIT_PROJECT_LABEL_ZH : INHERIT_PROJECT_LABEL_EN)
      : (zh ? "恢复继承（使用内置标准）" : "Restore inheritance (use built-in standard)");
    options.push({
      mode: "inherit",
      label: `${inheritLabel}${marker(current === undefined, zh)}`,
    });
  }
  return options;
}

/**
 * /agents → Settings → Permission mode submenu.
 *
 * Top-level loop: cancel exits; unknown selections warn without mutating.
 * Each scope opens its own picker; cancellations return to the top level.
 * Session state is in-memory only. Global/project saves verify read-back and
 * revoke cached grants before reporting success; failed saves leave the
 * effective mode and grants untouched.
 */
export async function showPermissionModeMenu(
  ctx: MenuCtx,
  isAlive: () => boolean = () => true,
): Promise<void> {
  const binding = activePreferences();
  const openedSessionId = currentSessionId(ctx);
  const openedCwd = ctx.cwd;
  const isCurrent = (): boolean =>
    isAlive() && currentSessionId(ctx) === openedSessionId && ctx.cwd === openedCwd;
  const staleWarning = (): void => {
    ctx.ui.notify(
      t("Settings changed — please select again.", "设置已变化，请重新选择。"),
      "warning",
    );
  };
  while (true) {
    if (!isCurrent()) return;
    const sessionId = currentSessionId(ctx);
    const projectKey = currentProjectKey(ctx.cwd);
    const trusted = projectTrusted(ctx, projectKey);
    const resolved = resolvePermission({ sessionId, project: projectKey, projectTrusted: trusted });
    const section = readGlobalPermissionSection();
    const sessionOverride = sessionId ? getSessionPermissionOverride(sessionId) : undefined;
    const projectOverride = projectKey && trusted ? section?.projects?.[projectKey]?.mode : undefined;
    const globalPermission = resolvePermission();
    const globalDefault = section?.global;
    const legacyGlobal = globalPermission.legacy;
    const stale = () => getLanguage() !== promptLanguage || currentProjectKey(ctx.cwd) !== projectKey ||
      projectTrusted(ctx, projectKey) !== trusted || (sessionId && getSessionPermissionOverride(sessionId) !== sessionOverride) ||
      JSON.stringify(readGlobalPermissionSection()) !== JSON.stringify(section) ||
      JSON.stringify(resolvePermission()) !== JSON.stringify(globalPermission) ||
      JSON.stringify(resolvePermission({ sessionId, project: projectKey, projectTrusted: trusted })) !== JSON.stringify(resolved);
    const memoryOn = resolved.sessionMemory;
    const promptLanguage = getLanguage();
    const zh = promptLanguage === "zh";
    const modeName = modeText(resolved.mode, zh);
    const globalText = legacyGlobal
      ? `${modeText(globalPermission.mode, zh)}${zh ? "（旧版）" : " (legacy)"}`
      : layerValue("global", globalDefault, zh);
    const sourceName = zh ? SOURCE_TEXT[resolved.source].zh : SOURCE_TEXT[resolved.source].en;
    const header = zh
      ? `权限模式 · 当前生效：${modeName}（来自${sourceName}）· 会话覆盖：${layerValue("session", sessionOverride, true)} · 项目覆盖：${trusted ? layerValue("project", projectOverride, true) : "不可用（项目未受信）"} · 全局默认：${globalText} · 会话记忆：${memoryOn ? "开" : "关"}`
      : `Permission mode · effective: ${modeName} (from ${sourceName}) · session: ${layerValue("session", sessionOverride)} · project: ${trusted ? layerValue("project", projectOverride) : "unavailable (untrusted project)"} · global: ${globalText} · memory: ${memoryOn ? "on" : "off"}`;
    const legacyHint = legacyGlobal
      ? zh
        ? " · 检测到旧版权限值：保持旧范围；请重新选择作用域以迁移"
        : " · legacy permission value kept at its old scope — re-select a scope to migrate"
      : "";
    const sessionLabel = t(
      `Session override (${layerValue("session", sessionOverride)})…`,
      `会话覆盖（${layerValue("session", sessionOverride, true)}）…`,
    );
    const projectLabel = t(
      `Trusted project override (${layerValue("project", projectOverride)})…`,
      `可信项目覆盖（${layerValue("project", projectOverride, true)}）…`,
    );
    const globalLabel = t(
      `Global default (${globalText})…`,
      `全局默认（${globalText}）…`,
    );
    const memoryLabel = t(
      `Session approval memory: ${memoryOn ? "on" : "off"} — toggle`,
      `会话批准记忆：${memoryOn ? "开" : "关"} — 切换`,
    );
    const clearLabel = t(
      "Clear session approvals — revoke approvals remembered in this session",
      "清除会话批准 — 撤销本会话已记录的批准",
    );
    const options: string[] = [sessionLabel];
    if (trusted) options.push(projectLabel);
    options.push(globalLabel, memoryLabel, clearLabel);

    const scopeHint = t(
      "YOLO auto-approves all enabled, permitted Forge tool operations including background commands and agents, not workflow decisions or third-party prompts.",
      "YOLO 自动批准所有已启用且允许的 Forge 工具操作，包括后台命令和子代理，不代签工作流决定或第三方确认。",
    );
    const value = await ctx.ui.select(`${header}${legacyHint}`, options);
    if (!isCurrent()) return;
    if (!value) return;
    if (stale()) {
      staleWarning();
      continue;
    }

    if (value === memoryLabel) {
      if (!sessionId) {
        ctx.ui.notify(
          t(
            "Cannot change session approval memory: no active session id in this context.",
            "无法切换会话批准记忆：当前上下文没有活动会话 ID。",
          ),
          "warning",
        );
        continue;
      }
      const next = !memoryOn;
      setSessionApprovalMemory(sessionId, next);
      if (!next) policyClearSessionOrdinaryGrants(sessionId);
      ctx.ui.notify(
        next
          ? t(
              "Session approval memory on: explicit approvals for identical requests in this session may be reused until revoked, memory is turned off, or the mode changes.",
              "会话批准记忆已开启：本会话内相同请求的明确批准可复用，直到撤权、关闭记忆或切换模式。",
            )
          : t(
              "Session approval memory off: remembered ordinary approvals were cleared; Git ignore metadata dedup still applies.",
              "会话批准记忆已关闭：已记录的普通批准已清除；Git 忽略配置去重仍然有效。",
            ),
        "info",
      );
      continue;
    }

    if (value === clearLabel) {
      if (!sessionId) {
        ctx.ui.notify(
          t(
            "Cannot clear session approvals: no active session id in this context.",
            "无法清除会话批准：当前上下文没有活动会话 ID。",
          ),
          "warning",
        );
        continue;
      }
      policyClearSessionApprovals(sessionId);
      ctx.ui.notify(
        t(
          "Session approvals cleared; later requests in this session will be re-evaluated.",
          "已清除会话批准；本会话之后的请求将重新评估。",
        ),
        "info",
      );
      continue;
    }

    const isSession = value === sessionLabel;
    const isProject = trusted && value === projectLabel;
    const isGlobal = value === globalLabel;
    if (!isSession && !isProject && !isGlobal) {
      ctx.ui.notify(
        t("Invalid permission mode option — please select again.", "无效的权限模式选项，请重新选择。"),
        "warning",
      );
      continue;
    }

    if (isSession) {
      if (!sessionId) {
        ctx.ui.notify(
          t(
            "Cannot set a session override: no active session id in this context.",
            "无法设置会话覆盖：当前上下文没有活动会话 ID。",
          ),
          "warning",
        );
        continue;
      }
      const currentText = layerValue("session", sessionOverride, zh);
      const sessionOptions = layerOptionLabels("session", sessionOverride, zh);
      const selection = await ctx.ui.select(
        t(
          `Session override — current: ${currentText} · saved with this session when available · ${scopeHint}`,
          `会话覆盖 — 当前：${currentText} · 有持久身份时保存到当前会话 · ${scopeHint}`,
        ),
        sessionOptions.map(option => option.label),
      );
      if (!isCurrent()) return;
      if (!selection) continue;
      if (stale()) {
        staleWarning();
        continue;
      }
      const picked = sessionOptions.find(option => option.label === selection);
      if (!picked) {
        ctx.ui.notify(
          t("Invalid permission mode option — please select again.", "无效的权限模式选项，请重新选择。"),
          "warning",
        );
        continue;
      }
      if (picked.mode === "inherit") {
        if (sessionOverride === undefined) {
          ctx.ui.notify(
            t("Session override already inherits.", "会话覆盖已是继承状态。"),
            "info",
          );
          continue;
        }
        if (binding && !binding.permission(sessionId, undefined, ctx.ui)) continue;
        setSessionPermissionOverride(sessionId, undefined);
        policyClearSessionApprovals(sessionId);
        ctx.ui.notify(
          t("Session override cleared; inheritance restored.", "会话覆盖已清除；已恢复继承。"),
          "info",
        );
        continue;
      }
      if (sessionOverride === picked.mode) {
        ctx.ui.notify(
          t(`Session override already ${modeText(picked.mode, zh)}.`, `会话覆盖已经是 ${modeText(picked.mode, zh)}。`),
          "info",
        );
        continue;
      }
      if (binding && !binding.permission(sessionId, picked.mode, ctx.ui)) continue;
      setSessionPermissionOverride(sessionId, picked.mode);
      policyClearSessionApprovals(sessionId);
      ctx.ui.notify(
        t(
          `Session override set to ${modeText(picked.mode, zh)}.`,
          `会话覆盖已设为 ${modeText(picked.mode, zh)}。`,
        ),
        "info",
      );
      continue;
    }

    if (isProject) {
      if (!projectKey) continue;
      const projectText = layerValue("project", projectOverride, zh);
      const projectOptions = layerOptionLabels("project", projectOverride, zh);
      const selection = await ctx.ui.select(
        t(
          `Trusted project override — current: ${projectText} · project: ${projectKey} · ${scopeHint}`,
          `可信项目覆盖 — 当前：${projectText} · 项目：${projectKey} · ${scopeHint}`,
        ),
        projectOptions.map(option => option.label),
      );
      if (!isCurrent()) return;
      if (!selection) continue;
      if (stale()) {
        staleWarning();
        continue;
      }
      const picked = projectOptions.find(option => option.label === selection);
      if (!picked) {
        ctx.ui.notify(
          t("Invalid permission mode option — please select again.", "无效的权限模式选项，请重新选择。"),
          "warning",
        );
        continue;
      }
      const nextMode = picked.mode === "inherit" ? undefined : picked.mode;
      if (nextMode === projectOverride) {
        ctx.ui.notify(
          nextMode === undefined
            ? t("Project override already inherits the global default.", "项目覆盖已继承全局默认。")
            : t(`Project override already ${modeText(nextMode, zh)}.`, `项目覆盖已经是 ${modeText(nextMode, zh)}。`),
          "info",
        );
        continue;
      }
      if (!saveProjectPermissionMode(projectKey, nextMode, ctx)) {
        const shown = nextMode === undefined ? (zh ? "继承" : "inherit") : modeText(nextMode, zh);
        ctx.ui.notify(
          t(
            `Failed to persist project override ${shown}; effective mode unchanged.`,
            `项目覆盖 ${shown} 保存失败；当前生效模式未改变。`,
          ),
          "warning",
        );
        continue;
      }
      policyInvalidatePermissionGrants(projectKey);
      ctx.ui.notify(
        nextMode === undefined
          ? t(
              `Project override cleared; this project inherits the global default.`,
              "项目覆盖已清除；本项目继承全局默认。",
            )
          : t(
              `Project override set to ${modeText(nextMode, zh)} for this trusted project; applies to sessions in this project without a session override.`,
              `可信项目覆盖已设为 ${modeText(nextMode, zh)}；适用于本项目中没有会话覆盖的会话。`,
            ),
        "info",
      );
      continue;
    }

    // Global default
    const currentGlobalText = globalText;
    const globalOptions = layerOptionLabels("global", globalDefault, zh);
    const selection = await ctx.ui.select(
      t(
        `Global default — current: ${currentGlobalText} · affects all projects without overrides and future sessions · switching revokes cached approvals · ${scopeHint}`,
        `全局默认 — 当前：${currentGlobalText} · 影响所有无覆盖项目及后续会话 · 切换即撤销已缓存批准 · ${scopeHint}`,
      ),
      globalOptions.map(option => option.label),
    );
    if (!isCurrent()) return;
    if (!selection) continue;
    if (stale()) {
      staleWarning();
      continue;
    }
    const picked = globalOptions.find(option => option.label === selection);
    if (!picked) {
      ctx.ui.notify(
        t("Invalid permission mode option — please select again.", "无效的权限模式选项，请重新选择。"),
        "warning",
      );
      continue;
    }
    const nextGlobal = picked.mode === "inherit" ? undefined : picked.mode;
    const shownGlobal = nextGlobal === undefined ? t("built-in standard", "内置标准") : modeText(nextGlobal, zh);
    if (globalDefault === nextGlobal && !legacyGlobal) {
      ctx.ui.notify(
        t(`Global default already ${shownGlobal}.`, `全局默认已经是 ${shownGlobal}。`),
        "info",
      );
      continue;
    }
    if (!saveGlobalPermissionMode(nextGlobal)) {
      ctx.ui.notify(
        t(
          `Failed to persist global default ${shownGlobal}; effective mode unchanged.`,
          `全局默认 ${shownGlobal} 保存失败；当前生效模式未改变。`,
        ),
        "warning",
      );
      continue;
    }
    policyInvalidatePermissionGrants();
    ctx.ui.notify(
      t(
        `Global default set to ${shownGlobal}; applies to all projects without overrides and future sessions; cached approvals revoked.`,
        `全局默认已设为 ${shownGlobal}；适用于所有无覆盖项目及后续会话；已缓存批准已撤销。`,
      ),
      "info",
    );
  }
}
