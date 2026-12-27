/**
 * Save receipts separate file operation, registry reload, effective source,
 * target state and model status. Reload failure never rolls back a saved
 * file; retrying reload never rewrites the file and re-verifies disk version.
 */
import { roleModelDefault } from "./role-model-default.js";
import { t } from "../../i18n.js";
import { reloadCustomAgents } from "../../agent-registry.js";
import { getAgentConfig } from "../../agent-types.js";
import type { ModelRegistry } from "../../model-resolver.js";
import {
  buildRoleEffectiveViews,
  effectiveSourceLabel,
  roleStatusLabel,
  type RoleEffectiveView,
} from "./role-effective.js";
import {
  resolveRoleTarget,
  type RoleEnvironment,
  type RoleScope,
  type RoleTarget,
} from "./role-target.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export type ReceiptOperation =
  | "create"
  | "edit"
  | "enable"
  | "disable"
  | "eject"
  | "delete"
  | "reset";

export type ReceiptFileStatus =
  | "saved"
  | "deleted"
  | "noop"
  | "conflict"
  | "failed"
  | "pending";

export type ReceiptReloadStatus = "succeeded" | "failed" | "not_run";

export type ReceiptTargetStatus =
  | "active"
  | "shadowed"
  | "disabled"
  | "not_loaded"
  | "parse_error"
  | "deleted"
  | "conflict"
  | "failed"
  | "unverified";

export type ReceiptModelStatus =
  | "available"
  | "unavailable"
  | "unverified"
  | "inherit";

export interface RoleSaveReceipt {
  operation: ReceiptOperation;
  roleName: string;
  scope: RoleScope;
  path?: string;
  file: {
    status: ReceiptFileStatus;
    version?: string;
    bytes?: number;
    message?: string;
  };
  reload: {
    status: ReceiptReloadStatus;
    error?: string;
  };
  effective: {
    source: "project" | "global" | "builtin" | "none" | "unknown";
    label: string;
    path?: string;
  };
  targetStatus: ReceiptTargetStatus;
  modelStatus: ReceiptModelStatus;
  limitations: string[];
  nextActions: string[];
  diagnostics: string[];
  createdAt: number;
  targetKey: string;
}

let lastReceipt: RoleSaveReceipt | undefined;

export function setLastRoleReceipt(receipt: RoleSaveReceipt | undefined): void {
  lastReceipt = receipt;
}

export function getLastRoleReceipt(): RoleSaveReceipt | undefined {
  return lastReceipt;
}

function normalizeReloadError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function reloadRoleRegistry(
  env: RoleEnvironment,
): Promise<{ status: "succeeded" | "failed"; error?: string }> {
  try {
    await reloadCustomAgents(env.cwd, {
      projectTrusted: env.projectTrusted,
      ...(env.agentDir ? { agentDir: env.agentDir } : {}),
    });
    return { status: "succeeded" };
  } catch (error) {
    return { status: "failed", error: normalizeReloadError(error) };
  }
}

function modelStatusFromView(view?: RoleEffectiveView): ReceiptModelStatus {
  if (!view) return "unverified";
  switch (view.modelCapability.status) {
    case "inherit":
      return "inherit";
    case "available":
      return "available";
    case "unavailable":
    case "invalid":
      return "unavailable";
    case "unverified":
    default:
      return "unverified";
  }
}

function activeViewForName(
  views: RoleEffectiveView[],
  roleName: string,
): RoleEffectiveView | undefined {
  return views.find(
    (view) => view.target.roleName.toLowerCase() === roleName.toLowerCase() && view.active,
  );
}

function viewForTarget(
  views: RoleEffectiveView[],
  target: RoleTarget,
): RoleEffectiveView | undefined {
  return views.find((view) => view.target.key === target.key)
    ?? views.find((view) => view.target.roleName.toLowerCase() === target.roleName.toLowerCase() && view.active);
}

function deriveTargetStatus(
  view: RoleEffectiveView | undefined,
  deleted: boolean,
): ReceiptTargetStatus {
  if (deleted && !view) return "deleted";
  if (!view) return "not_loaded";
  if (view.parseErrors.length > 0) return "parse_error";
  if (!view.enabled) return "disabled";
  if (view.active && !view.effectiveBlocked) return "active";
  if (view.shadowed) return "shadowed";
  if (view.active && view.effectiveBlocked) return "not_loaded";
  return "not_loaded";
}

export interface BuildReceiptInput {
  operation: ReceiptOperation;
  env: RoleEnvironment;
  target: RoleTarget;
  fileStatus: ReceiptFileStatus;
  fileVersion?: string;
  fileBytes?: number;
  fileMessage?: string;
  deleted?: boolean;
  modelRegistry?: ModelRegistry;
  reloadOverride?: { status: "succeeded" | "failed"; error?: string };
  conflict?: boolean;
}

/**
 * Run reload (unless already attempted) and verify actual effective state,
 * producing a receipt even when reload fails. Never writes or rolls back.
 */
export async function buildRoleSaveReceipt(input: BuildReceiptInput): Promise<RoleSaveReceipt> {
  const {
    operation,
    env,
    target,
    fileStatus,
    deleted = fileStatus === "deleted",
    modelRegistry,
  } = input;
  const diagnostics: string[] = [];
  const limitations: string[] = [];
  const reload = input.reloadOverride ?? await reloadRoleRegistry(env);
  if (reload.status === "failed") {
    limitations.push(t("File operation is separate from registry reload; the runtime has not verified this change.", "文件操作与注册表重新加载是分开的；运行时尚未验证此更改。"));
  }

  let views: RoleEffectiveView[] = [];
  if (reload.status === "succeeded") {
    try {
      views = await buildRoleEffectiveViews(env, modelRegistry);
    } catch (error) {
      diagnostics.push(t(`Effective role verification failed: ${normalizeReloadError(error)}`, `生效角色验证失败：${normalizeReloadError(error)}`));
    }
  }

  let view = viewForTarget(views, target);
  let effective = activeViewForName(views, target.roleName);
  const targetAfter = target.scope === "builtin"
    ? target
    : resolveRoleTarget(env, target.roleName, target.scope, { path: target.path });

  // Confirm runtime registry actually loaded the expected effective copy.
  if (reload.status === "succeeded" && effective && !deleted) {
    const runtime = getAgentConfig(target.roleName);
    if (!runtime) {
      diagnostics.push(t("Role registry does not expose the expected role after reload; it was not proven loaded.", "重新加载后角色注册表未暴露预期角色；无法证明已加载。"));
    } else if (runtime.enabled === false && effective.enabled) {
      diagnostics.push(t("Role registry marks the effective copy disabled although its file is enabled.", "角色注册表将生效副本标记为已停用，尽管其文件已启用。"));
    }
  }

  let targetStatus: ReceiptTargetStatus;
  if (input.conflict || fileStatus === "conflict") {
    targetStatus = "conflict";
  } else if (fileStatus === "failed") {
    targetStatus = "failed";
  } else if (reload.status === "failed") {
    targetStatus = "not_loaded";
    if (effective) limitations.push(t(`On-disk effective source appears to be ${effectiveSourceLabel(effective)}, but reload failed so it is not verified as active.`, `磁盘上的生效来源似乎是 ${effectiveSourceLabel(effective)}，但重新加载失败，因此无法验证其已生效。`));
  } else if (deleted) {
    // Report actual post-delete source (may be global override or built-in).
    targetStatus = "deleted";
    if (effective && effective.target.key === target.key) {
      diagnostics.push(t("Deleted target still appears active; runtime state could not be reconciled.", "已删除的目标仍显示为生效；无法协调运行时状态。"));
    }
  } else {
    targetStatus = deriveTargetStatus(view, false);
    if (targetStatus === "active" && view && !view.active) targetStatus = "shadowed";
    if (targetStatus === "active" && view && view.parseErrors.length > 0) targetStatus = "parse_error";
  }

  if (!effective && reload.status === "succeeded" && !deleted) {
    // For a saved built-in override whose parse failed, viewForTarget may be
    // missing/invalid; keep parse_error from the selected copy.
    if (view?.parseErrors.length) targetStatus = "parse_error";
  }

  if (reload.status === "succeeded" && effective && !deleted && effective.target.key !== target.key) {
    limitations.push(
      t(`Saved ${target.scope} copy is not the active source: ${effectiveSourceLabel(effective)} takes precedence.`, `保存的 ${target.scope} 副本不是生效来源：${effectiveSourceLabel(effective)} 优先。`),
    );
  }
  if (reload.status === "succeeded" && deleted && effective) {
    diagnostics.push(t(`Effective source after ${operation}: ${effectiveSourceLabel(effective)}.`, `${operation} 后的生效来源：${effectiveSourceLabel(effective)}。`));
  }
  if (reload.status === "succeeded" && deleted && !effective) {
    diagnostics.push(t(`No effective role source remains for "${target.roleName}" after ${operation}.`, `${operation} 后「${target.roleName}」不再有生效角色来源。`));
  }

  if (view && view.parseErrors.length > 0) {
    diagnostics.push(...view.parseErrors.map((error) => t(`Parse/validation: ${error}`, `解析/校验：${error}`)));
  }
  if (reload.status === "succeeded" && !deleted && targetAfter.issue) {
    diagnostics.push(t(`Disk verification: ${targetAfter.issue}`, `磁盘验证：${targetAfter.issue}`));
  }

  const effectiveSource = effective?.effectiveSource
    ? {
        source: effective.effectiveSource.scope,
        label: effectiveSourceLabel(effective),
        ...(effective.effectiveSource.path ? { path: effective.effectiveSource.path } : {}),
      }
    : reload.status !== "succeeded"
      ? { source: "unknown" as const, label: "unverified (reload failed)" }
      : { source: "none" as const, label: "none" };

  const modelStatus = reload.status !== "succeeded"
    ? "unverified"
    : modelStatusFromView(effective ?? view);

  if (modelStatus === "unavailable") limitations.push(t("Effective role model is unavailable or invalid; it is not dispatchable.", "生效角色模型不可用或无效；无法派发。"));
  if (modelStatus === "unverified") limitations.push(t("Effective role model could not be verified; saving does not prove dispatchability.", "无法验证生效角色模型；保存不能证明可派发。"));
  if (effective && modelStatus === "inherit") {
    const { inherited, source } = roleModelDefault(env);
    const fallback = inherited ? `${source}: ${inherited}` : source;
    limitations.push(t(`Without a task model: ${fallback}.`, `未指定任务模型时：${fallback}。`));
  }

  const nextActions: string[] = [];
  if (reload.status === "failed") nextActions.push(t("Retry reload only (does not rewrite the file)", "仅重试重新加载（不重写文件）"));
  if (effective && effective.target.key !== target.key && !deleted) nextActions.push(t("View effective copy", "查看生效副本"));
  if (targetStatus === "parse_error") nextActions.push(t("Continue fixing role", "继续修复角色"));
  if (targetStatus === "disabled") nextActions.push(t("Enable role", "启用角色"));
  if (effective && !effective.effectiveBlocked && reload.status === "succeeded") nextActions.push(t("Return to role pool", "返回角色池"));
  else nextActions.push(t("Return to role pool", "返回角色池"));
  if (reload.status === "succeeded" && targetStatus !== "active") nextActions.push(t("View effective copy", "查看生效副本"));
  const uniqueNext = [...new Set(nextActions)];

  const receipt: RoleSaveReceipt = {
    operation,
    roleName: target.roleName,
    scope: target.scope,
    ...(target.path ? { path: target.path } : {}),
    file: {
      status: fileStatus,
      ...(input.fileVersion ? { version: input.fileVersion } : {}),
      ...(input.fileBytes !== undefined ? { bytes: input.fileBytes } : {}),
      ...(input.fileMessage ? { message: input.fileMessage } : {}),
      ...(fileStatus === "noop" && !input.fileVersion && target.version ? { version: target.version } : {}),
    },
    reload: {
      status: reload.status,
      ...(reload.error ? { error: reload.error } : {}),
    },
    effective: effectiveSource,
    targetStatus,
    modelStatus,
    limitations: [...new Set(limitations)],
    nextActions: uniqueNext,
    diagnostics: [...new Set(diagnostics)],
    createdAt: Date.now(),
    targetKey: target.key,
  };
  setLastRoleReceipt(receipt);
  return receipt;
}

function versionOfBuffer(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Retry only the reload. Never rewrites a file. Verifies that the target's
 * on-disk version still matches the receipt before reloading; a third-party
 * change is reported instead of silently adopting it.
 */
export async function retryRoleReload(
  receipt: RoleSaveReceipt,
  env: RoleEnvironment,
  modelRegistry?: ModelRegistry,
): Promise<RoleSaveReceipt> {
  const scope = receipt.scope;
  const target = resolveRoleTarget(env, receipt.roleName, scope, {
    ...(receipt.path ? { path: receipt.path } : {}),
  });
  if (scope !== "builtin" && receipt.file.status !== "deleted") {
    let diskVersion: string | undefined;
    if (target.exists && target.path) {
      try {
        diskVersion = versionOfBuffer(await readFile(target.path));
      } catch (error) {
        const changed: RoleSaveReceipt = {
          ...receipt,
          reload: { status: "not_run", error: `Disk version could not be read before reload: ${normalizeReloadError(error)}` },
          limitations: [
            ...new Set([
              ...receipt.limitations,
              "Reload retry skipped: the role file could not be read; no file was modified.",
            ]),
          ],
          nextActions: ["Return to role pool", "View effective copy"],
          createdAt: Date.now(),
        };
        setLastRoleReceipt(changed);
        return changed;
      }
    }
    const expectedVersion = receipt.file.version ?? target.version;
    if (!target.exists) {
      const changed: RoleSaveReceipt = {
        ...receipt,
        reload: { status: "not_run", error: "Role file was removed on disk after the save receipt." },
        targetStatus: "deleted",
        limitations: [
          ...new Set([
            ...receipt.limitations,
            "Reload retry skipped: the saved role file no longer exists on disk (third-party change).",
          ]),
        ],
        nextActions: ["Return to role pool"],
        createdAt: Date.now(),
      };
      setLastRoleReceipt(changed);
      return changed;
    }
    if (expectedVersion && diskVersion && diskVersion !== expectedVersion) {
      const changed: RoleSaveReceipt = {
        ...receipt,
        reload: { status: "not_run", error: "Role file version changed on disk since this receipt." },
        effective: { source: "unknown", label: "unverified (disk version changed)" },
        targetStatus: "conflict",
        limitations: [
          ...new Set([
            ...receipt.limitations,
            "Reload retry skipped: disk content changed after the saved version; review the file before continuing. No file was rewritten.",
          ]),
        ],
        diagnostics: [
          ...new Set([...receipt.diagnostics, `Expected disk version ${expectedVersion}, found ${diskVersion}.`]),
        ],
        nextActions: ["Return to role pool", "View effective copy"],
        createdAt: Date.now(),
      };
      setLastRoleReceipt(changed);
      return changed;
    }
  }

  const reload = await reloadRoleRegistry(env);
  const updated = await buildRoleSaveReceipt({
    operation: receipt.operation,
    env,
    target,
    fileStatus: receipt.file.status,
    fileVersion: receipt.file.version,
    fileBytes: receipt.file.bytes,
    fileMessage: receipt.file.status === "noop" ? "Reload retried without rewriting the file." : "Reload retried without rewriting the file.",
    deleted: receipt.file.status === "deleted",
    modelRegistry,
    reloadOverride: reload,
  });
  const merged: RoleSaveReceipt = {
    ...updated,
    file: { ...receipt.file, ...updated.file, status: receipt.file.status },
    limitations: [...new Set([
      ...receipt.limitations.filter((item) => !item.startsWith("File operation is separate")),
      ...updated.limitations,
      "Retry reload only; the role file was not written again.",
    ])],
    nextActions: updated.nextActions,
  };
  setLastRoleReceipt(merged);
  return merged;
}

export function formatRoleReceipt(receipt: RoleSaveReceipt): string {
  const lines: string[] = [];
  lines.push(t(`Operation: ${receipt.operation}`, `操作：${receipt.operation}`));
  lines.push(t(`Role: ${receipt.roleName}`, `角色：${receipt.roleName}`));
  lines.push(t(`Target: ${receipt.scope}${receipt.path ? ` — ${receipt.path}` : ""}`, `目标：${receipt.scope}${receipt.path ? ` — ${receipt.path}` : ""}`));
  lines.push(t(`File: ${receipt.file.status}${receipt.file.message ? ` (${receipt.file.message})` : ""}${receipt.file.version ? ` [version ${receipt.file.version.slice(0, 12)}]` : ""}`, `文件：${receipt.file.status}${receipt.file.message ? `（${receipt.file.message}）` : ""}${receipt.file.version ? ` [版本 ${receipt.file.version.slice(0, 12)}]` : ""}`));
  lines.push(t(`Reload: ${receipt.reload.status}${receipt.reload.error ? ` — ${receipt.reload.error}` : ""}`, `重新加载：${receipt.reload.status}${receipt.reload.error ? ` — ${receipt.reload.error}` : ""}`));
  lines.push(t(`Effective source: ${receipt.effective.label}`, `生效来源：${receipt.effective.label}`));
  lines.push(t(`Target status: ${receipt.targetStatus}`, `目标状态：${receipt.targetStatus}`));
  lines.push(t(`Model status: ${receipt.modelStatus}`, `模型状态：${receipt.modelStatus}`));
  for (const limitation of receipt.limitations) lines.push(t(`Limitation: ${limitation}`, `限制：${limitation}`));
  for (const diagnostic of receipt.diagnostics) lines.push(t(`Diagnostic: ${diagnostic}`, `诊断：${diagnostic}`));
  lines.push(t(`Next: ${receipt.nextActions.join(" | ")}`, `下一步：${receipt.nextActions.join(" | ")}`));
  return lines.join("\n");
}

export function receiptHasFailure(receipt: RoleSaveReceipt): boolean {
  return (
    receipt.file.status === "failed" ||
    receipt.file.status === "conflict" ||
    receipt.reload.status === "failed" ||
    receipt.targetStatus === "parse_error" ||
    receipt.targetStatus === "conflict" ||
    receipt.targetStatus === "failed"
  );
}

export function receiptIsVerifiedActive(receipt: RoleSaveReceipt): boolean {
  return (
    receipt.file.status !== "failed" &&
    receipt.file.status !== "conflict" &&
    receipt.reload.status === "succeeded" &&
    receipt.targetStatus === "active" &&
    receipt.modelStatus !== "unavailable" &&
    receipt.modelStatus !== "unverified"
  );
}

export function describeViewStatus(view: RoleEffectiveView): string {
  return `${roleStatusLabel(view)} (target ${view.target.scope})`;
}
