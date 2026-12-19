/**
 * Save receipts separate file operation, registry reload, effective source,
 * target state and model status. Reload failure never rolls back a saved
 * file; retrying reload never rewrites the file and re-verifies disk version.
 */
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
    limitations.push("File operation is separate from registry reload; the runtime has not verified this change.");
  }

  let views: RoleEffectiveView[] = [];
  if (reload.status === "succeeded") {
    try {
      views = await buildRoleEffectiveViews(env, modelRegistry);
    } catch (error) {
      diagnostics.push(`Effective role verification failed: ${normalizeReloadError(error)}`);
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
      diagnostics.push("Role registry does not expose the expected role after reload; it was not proven loaded.");
    } else if (runtime.enabled === false && effective.enabled) {
      diagnostics.push("Role registry marks the effective copy disabled although its file is enabled.");
    }
  }

  let targetStatus: ReceiptTargetStatus;
  if (input.conflict || fileStatus === "conflict") {
    targetStatus = "conflict";
  } else if (fileStatus === "failed") {
    targetStatus = "failed";
  } else if (reload.status === "failed") {
    targetStatus = "not_loaded";
    if (effective) limitations.push(`On-disk effective source appears to be ${effectiveSourceLabel(effective)}, but reload failed so it is not verified as active.`);
  } else if (deleted) {
    // Report actual post-delete source (may be global override or built-in).
    targetStatus = "deleted";
    if (effective && effective.target.key === target.key) {
      diagnostics.push("Deleted target still appears active; runtime state could not be reconciled.");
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
      `Saved ${target.scope} copy is not the active source: ${effectiveSourceLabel(effective)} takes precedence.`,
    );
  }
  if (reload.status === "succeeded" && deleted && effective) {
    diagnostics.push(`Effective source after ${operation}: ${effectiveSourceLabel(effective)}.`);
  }
  if (reload.status === "succeeded" && deleted && !effective) {
    diagnostics.push(`No effective role source remains for "${target.roleName}" after ${operation}.`);
  }

  if (view && view.parseErrors.length > 0) {
    diagnostics.push(...view.parseErrors.map((error) => `Parse/validation: ${error}`));
  }
  if (reload.status === "succeeded" && !deleted && targetAfter.issue) {
    diagnostics.push(`Disk verification: ${targetAfter.issue}`);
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

  if (modelStatus === "unavailable") limitations.push("Effective role model is unavailable or invalid; it is not dispatchable.");
  if (modelStatus === "unverified") limitations.push("Effective role model could not be verified; saving does not prove dispatchability.");
  if (view?.modelCapability.status === "inherit") limitations.push("Role inherits the parent model at dispatch.");

  const nextActions: string[] = [];
  if (reload.status === "failed") nextActions.push("Retry reload only (does not rewrite the file)");
  if (effective && effective.target.key !== target.key && !deleted) nextActions.push("View effective copy");
  if (targetStatus === "parse_error") nextActions.push("Continue fixing role");
  if (targetStatus === "disabled") nextActions.push("Enable role");
  if (effective && !effective.effectiveBlocked && reload.status === "succeeded") nextActions.push("Return to role pool");
  else nextActions.push("Return to role pool");
  if (reload.status === "succeeded" && targetStatus !== "active") nextActions.push("View effective copy");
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
  lines.push(`Operation: ${receipt.operation}`);
  lines.push(`Role: ${receipt.roleName}`);
  lines.push(`Target: ${receipt.scope}${receipt.path ? ` — ${receipt.path}` : ""}`);
  lines.push(`File: ${receipt.file.status}${receipt.file.message ? ` (${receipt.file.message})` : ""}${receipt.file.version ? ` [version ${receipt.file.version.slice(0, 12)}]` : ""}`);
  lines.push(`Reload: ${receipt.reload.status}${receipt.reload.error ? ` — ${receipt.reload.error}` : ""}`);
  lines.push(`Effective source: ${receipt.effective.label}`);
  lines.push(`Target status: ${receipt.targetStatus}`);
  lines.push(`Model status: ${receipt.modelStatus}`);
  for (const limitation of receipt.limitations) lines.push(`Limitation: ${limitation}`);
  for (const diagnostic of receipt.diagnostics) lines.push(`Diagnostic: ${diagnostic}`);
  lines.push(`Next: ${receipt.nextActions.join(" | ")}`);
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
