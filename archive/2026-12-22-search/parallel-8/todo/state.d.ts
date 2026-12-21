/**
 * todo/state.ts — Pure, immutable state machine for the todo list.
 *
 * A snapshot is `{ tasks, nextId }`. Every successful mutation returns a new,
 * deeply frozen snapshot; failures never mutate the input, consume an ID, or
 * partially write state.
 */
export declare const TODO_STATUSES: readonly ["pending", "in_progress", "completed"];
export type TodoStatus = (typeof TODO_STATUSES)[number];
export declare const TODO_PRIORITIES: readonly ["high", "medium", "low"];
export type TodoPriority = (typeof TODO_PRIORITIES)[number];
export declare const TODO_ACTION_NAMES: readonly ["create", "update", "get", "delete", "list", "clear"];
export type TodoActionName = (typeof TODO_ACTION_NAMES)[number];
export declare const TODO_MAX_TASKS = 100;
export declare const TODO_TEXT_MAX_CODE_POINTS = 200;
export interface TodoTask {
    readonly id: number;
    readonly subject: string;
    readonly status: TodoStatus;
    readonly priority: TodoPriority;
    readonly activeForm?: string;
}
export interface TodoSnapshot {
    readonly tasks: readonly TodoTask[];
    readonly nextId: number;
}
export interface TodoCreateParams {
    action: "create";
    subject: string;
    status?: TodoStatus;
    priority?: TodoPriority;
    activeForm?: string;
}
export interface TodoUpdateParams {
    action: "update";
    id: number;
    subject?: string;
    priority?: TodoPriority;
    status?: TodoStatus;
    activeForm?: string;
}
export interface TodoGetParams {
    action: "get";
    id: number;
}
export interface TodoDeleteParams {
    action: "delete";
    id: number;
}
export interface TodoListParams {
    action: "list";
}
export interface TodoClearParams {
    action: "clear";
}
export type TodoActionParams = TodoCreateParams | TodoUpdateParams | TodoGetParams | TodoDeleteParams | TodoListParams | TodoClearParams;
export interface NormalizedTodoCreateParams {
    readonly action: "create";
    readonly subject: string;
    readonly status: TodoStatus;
    readonly priority: TodoPriority;
    readonly activeForm?: string;
}
export interface NormalizedTodoUpdateParams {
    readonly action: "update";
    readonly id: number;
    readonly subject?: string;
    readonly priority?: TodoPriority;
    readonly status?: TodoStatus;
    readonly activeForm?: string;
}
export interface NormalizedTodoGetParams {
    readonly action: "get";
    readonly id: number;
}
export interface NormalizedTodoDeleteParams {
    readonly action: "delete";
    readonly id: number;
}
export interface NormalizedTodoListParams {
    readonly action: "list";
}
export interface NormalizedTodoClearParams {
    readonly action: "clear";
}
export type NormalizedTodoActionParams = NormalizedTodoCreateParams | NormalizedTodoUpdateParams | NormalizedTodoGetParams | NormalizedTodoDeleteParams | NormalizedTodoListParams | NormalizedTodoClearParams;
export type TodoErrorCode = "invalid_params" | "unknown_action" | "unknown_key" | "invalid_id" | "invalid_subject" | "invalid_active_form" | "invalid_status" | "invalid_priority" | "empty_update" | "not_found" | "capacity_exceeded" | "in_progress_conflict" | "next_id_overflow" | "invalid_snapshot" | "aborted";
export declare class TodoError extends Error {
    readonly code: TodoErrorCode;
    readonly details?: Readonly<Record<string, unknown>>;
    constructor(code: TodoErrorCode, message: string, details?: Record<string, unknown>);
}
export type TodoFailure = {
    ok: false;
    error: TodoError;
};
export type TodoSnapshotValidationResult = {
    ok: true;
    snapshot: TodoSnapshot;
} | TodoFailure;
export type TodoParamsNormalizationResult = {
    ok: true;
    action: TodoActionName;
    params: NormalizedTodoActionParams;
} | TodoFailure;
export interface TodoActionResultSuccess {
    ok: true;
    action: TodoActionName;
    params: NormalizedTodoActionParams;
    snapshot: TodoSnapshot;
    /** Target task for create/update/get/delete. Omitted for list/clear. */
    task?: TodoTask;
}
export type TodoActionResult = TodoActionResultSuccess | TodoFailure;
export interface TodoApplyOptions {
    signal?: AbortSignal;
}
export declare function isTodoAction(value: unknown): value is TodoActionName;
export declare function isTodoStatus(value: unknown): value is TodoStatus;
export declare function isTodoPriority(value: unknown): value is TodoPriority;
export declare function createEmptyTodoSnapshot(): TodoSnapshot;
/**
 * Validate and normalize an action request independent of any snapshot.
 * Unknown keys, unknown actions, invalid ids/enums/text, and empty updates
 * are all rejected here.
 */
export declare function normalizeTodoActionParams(input: unknown): TodoParamsNormalizationResult;
/**
 * Validate a canonical v1 snapshot `{ tasks, nextId }`.
 * Returns a fresh, deeply frozen copy on success.
 */
export declare function validateTodoSnapshot(input: unknown): TodoSnapshotValidationResult;
/**
 * Apply one todo action to a snapshot.
 * Returns an immutable new snapshot on success, or a structured error.
 */
export declare function applyTodoAction(snapshotInput: TodoSnapshot, paramsInput: unknown, options?: TodoApplyOptions): TodoActionResult;
