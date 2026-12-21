/**
 * todo/replay.ts — Decode v1 todo details and recover state from a Pi branch.
 *
 * Only successful, top-level tool results from this extension are trusted as
 * truth. Foreign same-name results, failures, and corrupt v1 records are
 * skipped with diagnostics; an unsupported newer version blocks recovery.
 */
import { type NormalizedTodoActionParams, type TodoActionName, type TodoSnapshot } from "./state.js";
export type TodoDecodeErrorCode = "invalid_details" | "failed_result" | "foreign_source" | "unsupported_version" | "invalid_version" | "invalid_action" | "invalid_params" | "invalid_snapshot";
export type TodoDetailsDecodeResult = {
    ok: true;
    snapshot: TodoSnapshot;
    action: TodoActionName;
    params: NormalizedTodoActionParams;
} | {
    ok: false;
    code: TodoDecodeErrorCode;
    message: string;
};
export type TodoReplayDiagnosticCode = "unreadable_branch" | "failed_result" | TodoDecodeErrorCode;
export interface TodoReplayDiagnostic {
    index?: number;
    code: TodoReplayDiagnosticCode;
    message: string;
}
export type TodoRecoveryResult = {
    status: "ok";
    snapshot: TodoSnapshot;
    diagnostics: TodoReplayDiagnostic[];
} | {
    status: "unsupported";
    diagnostics: TodoReplayDiagnostic[];
} | {
    status: "unreadable";
    diagnostics: TodoReplayDiagnostic[];
};
/**
 * Decode a tool result `details` payload into a validated v1 snapshot.
 * Derived `todos` are intentionally ignored: `tasks` and `nextId` are truth.
 */
export declare function decodeTodoDetails(details: unknown): TodoDetailsDecodeResult;
/**
 * Recover the latest valid todo snapshot from Pi branch entries.
 *
 * The argument may be an array of branch entries or a reader function
 * (e.g. `sessionManager.getBranch`). Non-array input or a throwing reader
 * yields `status: "unreadable"`; an unsupported newer version yields
 * `status: "unsupported"` without a snapshot.
 */
export declare function recoverTodoFromBranch(branchOrReader: unknown): TodoRecoveryResult;
