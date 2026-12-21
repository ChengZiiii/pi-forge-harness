/**
 * todo/replay.ts — Decode v1 todo details and recover state from a Pi branch.
 *
 * Only successful, top-level tool results from this extension are trusted as
 * truth. Foreign same-name results, failures, and corrupt v1 records are
 * skipped with diagnostics; an unsupported newer version blocks recovery.
 */

import {
  createEmptyTodoSnapshot,
  isTodoAction,
  normalizeTodoActionParams,
  validateTodoSnapshot,
  type NormalizedTodoActionParams,
  type TodoActionName,
  type TodoSnapshot,
} from "./state.js";

export type TodoDecodeErrorCode =
  | "invalid_details"
  | "failed_result"
  | "foreign_source"
  | "unsupported_version"
  | "invalid_version"
  | "invalid_action"
  | "invalid_params"
  | "invalid_snapshot";

export type TodoDetailsDecodeResult =
  | {
      ok: true;
      snapshot: TodoSnapshot;
      action: TodoActionName;
      params: NormalizedTodoActionParams;
    }
  | { ok: false; code: TodoDecodeErrorCode; message: string };

export type TodoReplayDiagnosticCode =
  | "unreadable_branch"
  | "failed_result"
  | TodoDecodeErrorCode;

export interface TodoReplayDiagnostic {
  index?: number;
  code: TodoReplayDiagnosticCode;
  message: string;
}

export type TodoRecoveryResult =
  | {
      status: "ok";
      snapshot: TodoSnapshot;
      diagnostics: TodoReplayDiagnostic[];
    }
  | { status: "unsupported"; diagnostics: TodoReplayDiagnostic[] }
  | { status: "unreadable"; diagnostics: TodoReplayDiagnostic[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDetailsError(details: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(details, "error")) return false;
  const error = details.error;
  if (error === undefined || error === null || error === false || error === "") {
    return false;
  }
  if (typeof error === "string") {
    return error.trim().length > 0;
  }
  return true;
}

/**
 * Decode a tool result `details` payload into a validated v1 snapshot.
 * Derived `todos` are intentionally ignored: `tasks` and `nextId` are truth.
 */
export function decodeTodoDetails(details: unknown): TodoDetailsDecodeResult {
  if (!isRecord(details)) {
    return {
      ok: false,
      code: "invalid_details",
      message: "todo details must be an object",
    };
  }

  if (hasDetailsError(details)) {
    return {
      ok: false,
      code: "failed_result",
      message: "todo details contain an error",
    };
  }

  if (details.source !== "pi-forge") {
    return {
      ok: false,
      code: "foreign_source",
      message: "todo details are not from pi-forge",
    };
  }

  const version = details.version;
  if (version !== 1) {
    if (typeof version === "number" && Number.isFinite(version) && version > 1) {
      return {
        ok: false,
        code: "unsupported_version",
        message: `Unsupported pi-forge todo version: ${version}`,
      };
    }
    return {
      ok: false,
      code: "invalid_version",
      message: "Invalid pi-forge todo version",
    };
  }

  const action = details.action;
  if (!isTodoAction(action)) {
    return {
      ok: false,
      code: "invalid_action",
      message: "Invalid or missing todo action in details",
    };
  }

  const normalized = normalizeTodoActionParams(details.params);
  if (!normalized.ok) {
    return {
      ok: false,
      code: "invalid_params",
      message: "Invalid todo params in details",
    };
  }
  if (normalized.action !== action) {
    return {
      ok: false,
      code: "invalid_action",
      message: "Todo details action does not match params.action",
    };
  }

  const snapshotResult = validateTodoSnapshot({
    tasks: details.tasks,
    nextId: details.nextId,
  });
  if (!snapshotResult.ok) {
    return {
      ok: false,
      code: "invalid_snapshot",
      message: snapshotResult.error.message,
    };
  }

  return {
    ok: true,
    snapshot: snapshotResult.snapshot,
    action,
    params: normalized.params,
  };
}

function extractMessage(entry: unknown): Record<string, unknown> | null {
  if (!isRecord(entry)) return null;
  const type = entry.type;
  if (type !== undefined && type !== "message") return null;
  const message = entry.message;
  if (!isRecord(message)) return null;
  return message;
}

function sortDiagnostics(
  diagnostics: TodoReplayDiagnostic[],
): TodoReplayDiagnostic[] {
  return diagnostics
    .slice()
    .sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
}

function unreadableResult(message: string): TodoRecoveryResult {
  return {
    status: "unreadable",
    diagnostics: [{ code: "unreadable_branch", message }],
  };
}

/**
 * Recover the latest valid todo snapshot from Pi branch entries.
 *
 * The argument may be an array of branch entries or a reader function
 * (e.g. `sessionManager.getBranch`). Non-array input or a throwing reader
 * yields `status: "unreadable"`; an unsupported newer version yields
 * `status: "unsupported"` without a snapshot.
 */
export function recoverTodoFromBranch(
  branchOrReader: unknown,
): TodoRecoveryResult {
  let entries: unknown;
  try {
    entries =
      typeof branchOrReader === "function"
        ? (branchOrReader as () => unknown)()
        : branchOrReader;
  } catch {
    return unreadableResult("Failed to read session branch");
  }

  if (!Array.isArray(entries)) {
    return unreadableResult("Session branch is not readable");
  }

  const diagnostics: TodoReplayDiagnostic[] = [];
  try {
    for (let i = entries.length - 1; i >= 0; i--) {
      const message = extractMessage(entries[i]);
      if (!message) continue;
      if (message.role !== "toolResult") continue;
      if (message.toolName !== "todo") continue;

      if (message.isError === true) {
        diagnostics.push({
          index: i,
          code: "failed_result",
          message: "Skipped failed todo tool result",
        });
        continue;
      }

      const decoded = decodeTodoDetails(message.details);
      if (decoded.ok) {
        return {
          status: "ok",
          snapshot: decoded.snapshot,
          diagnostics: sortDiagnostics(diagnostics),
        };
      }

      diagnostics.push({
        index: i,
        code: decoded.code,
        message: decoded.message,
      });
      if (decoded.code === "unsupported_version") {
        return {
          status: "unsupported",
          diagnostics: sortDiagnostics(diagnostics),
        };
      }
    }
  } catch {
    return unreadableResult("Failed to read session branch");
  }

  return {
    status: "ok",
    snapshot: createEmptyTodoSnapshot(),
    diagnostics: sortDiagnostics(diagnostics),
  };
}
