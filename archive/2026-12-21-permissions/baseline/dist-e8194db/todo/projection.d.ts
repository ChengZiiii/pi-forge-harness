/**
 * todo/projection.ts — Pure, read-only projections of a todo snapshot.
 *
 * Every function derives its output from the single canonical snapshot (or
 * from explicitly passed inputs) without reading/writing sessions, mutating
 * inputs, or sharing mutable references. No product state lives here.
 */
import { type NormalizedTodoActionParams, type TodoActionName, type TodoActionParams, type TodoPriority, type TodoSnapshot, type TodoStatus, type TodoTask } from "./state.js";
export interface TodoViewItem {
    id: number;
    content: string;
    status: TodoStatus;
    priority: TodoPriority;
}
export interface TodoToolDetailsV1 {
    source: "pi-forge";
    version: 1;
    action: TodoActionName;
    params: NormalizedTodoActionParams;
    nextId: number;
    tasks: TodoTask[];
    todos: TodoViewItem[];
}
/**
 * Encode a successful action into the canonical v1 details payload.
 * `tasks` is copied verbatim; `todos` is derived in the same order.
 */
export declare function encodeTodoDetails(actionParams: TodoActionParams | NormalizedTodoActionParams | unknown, snapshotInput: TodoSnapshot): TodoToolDetailsV1;
/** Readable text for a successful `todo` action. Failures are caller-owned. */
export declare function formatTodoResultText(actionParams: TodoActionParams | NormalizedTodoActionParams | unknown, snapshotInput: TodoSnapshot): string;
/** Full `/todos` table as plain text lines (no ANSI). */
export declare function formatTodoListLines(snapshotInput: TodoSnapshot): string[];
/** Full `/todos` table as one newline-joined string. */
export declare function formatTodoListText(snapshotInput: TodoSnapshot): string;
export interface TodoProgressSummary {
    total: number;
    completed: number;
    pending: number;
    inProgress: number;
    isEmpty: boolean;
    allCompleted: boolean;
    hasIncomplete: boolean;
    /** All incomplete tasks: in_progress first, then pending in creation order. */
    incomplete: TodoTask[];
    /** At most maxVisible incomplete tasks. */
    visible: TodoTask[];
    hiddenCount: number;
}
export declare function summarizeTodoProgress(snapshotInput: TodoSnapshot, maxVisible?: number): TodoProgressSummary;
/** Truncate plain text to a terminal cell width, counting CJK wide characters as two cells. */
export declare function truncateTodoLine(text: string, maxWidth: number): string;
export interface TodoProgressFormatOptions {
    maxVisible?: number;
    maxWidth?: number;
}
/**
 * Plain-text progress lines for the RPC/widget projection (no ANSI).
 * Returns `undefined` when the widget should be withdrawn: empty, all done,
 * missing/invalid snapshot (stale/cleared state).
 */
export declare function formatTodoProgressLines(snapshotInput: TodoSnapshot | null | undefined, options?: TodoProgressFormatOptions): string[] | undefined;
export interface TodoPage {
    lines: string[];
    page: number;
    pageCount: number;
    total: number;
    start: number;
    end: number;
    hasPrevious: boolean;
    hasNext: boolean;
}
/** Paginate arbitrary plain-text lines without mutating the input array. */
export declare function paginateTodoLines(lines: readonly string[], page: number, pageSize: number): TodoPage;
export interface RpivTodoItem {
    id: string;
    text: string;
    status: TodoStatus;
    completed: boolean;
    activeForm?: string;
}
export interface RpivTodoEvent {
    action: TodoActionName;
    items: RpivTodoItem[];
}
/**
 * Paseo 0.21.3 `rpiv-todo` rule mapping for the `details` payload:
 * requires a valid `action` and `params.action`, a `tasks` array, ignores
 * `source`/`version`/`priority` extras, filters `deleted` rows, and emits
 * string IDs with `{id, text, status, completed, activeForm?}`.
 * Returns `null` when the payload must not be treated as a todo event.
 */
export declare function toRpivTodoEvent(details: unknown): RpivTodoEvent | null;
/**
 * Map a Pi realtime tool result event or a history toolResult message to the
 * same `rpiv-todo` event. Requires exact toolName `todo`, a completed run,
 * no error, and object details; running/failed results return `null`.
 */
export declare function mapPiTodoToolResult(input: unknown): RpivTodoEvent | null;
export interface ExternalTodoViewItem {
    id: number;
    content: string;
    status: TodoStatus;
    priority?: TodoPriority;
    activeForm?: string;
}
/**
 * Read-only Pi App / Percho style `todos` view parser.
 * Accepts a details object (`todos` array) or a bare array. Content falls
 * back across `content`, `text`, `subject`, `title`; status falls back to
 * `done` boolean. Unreadable rows are filtered out; unparseable input (`null`)
 * is distinct from an empty list (`[]`). Never writes state.
 */
export declare function readExternalTodosView(input: unknown): ExternalTodoViewItem[] | null;
