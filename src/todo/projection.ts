/**
 * todo/projection.ts — Pure, read-only projections of a todo snapshot.
 *
 * Every function derives its output from the single canonical snapshot (or
 * from explicitly passed inputs) without reading/writing sessions, mutating
 * inputs, or sharing mutable references. No product state lives here.
 */

import {
  isTodoAction,
  isTodoPriority,
  isTodoStatus,
  normalizeTodoActionParams,
  validateTodoSnapshot,
  type NormalizedTodoActionParams,
  type TodoActionName,
  type TodoActionParams,
  type TodoPriority,
  type TodoSnapshot,
  type TodoStatus,
  type TodoTask,
} from "./state.js";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneTask(task: TodoTask): TodoTask {
  const copy: {
    id: number;
    subject: string;
    status: TodoStatus;
    priority: TodoPriority;
    activeForm?: string;
  } = {
    id: task.id,
    subject: task.subject,
    status: task.status,
    priority: task.priority,
  };
  if (task.activeForm !== undefined) {
    copy.activeForm = task.activeForm;
  }
  return copy;
}

function cloneParams(
  params: NormalizedTodoActionParams,
): NormalizedTodoActionParams {
  return { ...params };
}

function requireValidSnapshot(snapshot: TodoSnapshot): TodoSnapshot {
  const result = validateTodoSnapshot(snapshot);
  if (!result.ok) throw result.error;
  return result.snapshot;
}

function requireNormalizedParams(
  params: TodoActionParams | NormalizedTodoActionParams | unknown,
): NormalizedTodoActionParams {
  const result = normalizeTodoActionParams(params);
  if (!result.ok) throw result.error;
  return result.params;
}

function completedCount(snapshot: TodoSnapshot): number {
  let count = 0;
  for (const task of snapshot.tasks) {
    if (task.status === "completed") count++;
  }
  return count;
}

function formatTaskLine(task: TodoTask): string {
  const active =
    task.activeForm !== undefined ? ` (active: ${task.activeForm})` : "";
  return `#${task.id} [${task.status}, ${task.priority}] ${task.subject}${active}`;
}

function progressLine(snapshot: TodoSnapshot): string {
  const done = completedCount(snapshot);
  return `Progress: ${done}/${snapshot.tasks.length} completed`;
}

/**
 * Encode a successful action into the canonical v1 details payload.
 * `tasks` is copied verbatim; `todos` is derived in the same order.
 */
export function encodeTodoDetails(
  actionParams: TodoActionParams | NormalizedTodoActionParams | unknown,
  snapshotInput: TodoSnapshot,
): TodoToolDetailsV1 {
  const params = requireNormalizedParams(actionParams);
  const snapshot = requireValidSnapshot(snapshotInput);

  const tasks = snapshot.tasks.map((task) => cloneTask(task));
  const todos: TodoViewItem[] = snapshot.tasks.map((task) => ({
    id: task.id,
    content: task.subject,
    status: task.status,
    priority: task.priority,
  }));

  return {
    source: "pi-forge",
    version: 1,
    action: params.action,
    params: cloneParams(params),
    nextId: snapshot.nextId,
    tasks,
    todos,
  };
}

/** Readable text for a successful `todo` action. Failures are caller-owned. */
export function formatTodoResultText(
  actionParams: TodoActionParams | NormalizedTodoActionParams | unknown,
  snapshotInput: TodoSnapshot,
): string {
  const params = requireNormalizedParams(actionParams);
  const snapshot = requireValidSnapshot(snapshotInput);

  switch (params.action) {
    case "create": {
      const createdId = snapshot.nextId - 1;
      const created = snapshot.tasks.find((t) => t.id === createdId);
      const first = created
        ? `Created task ${formatTaskLine(created)}`
        : "Created task";
      return `${first}\n${progressLine(snapshot)}`;
    }
    case "update": {
      const target = snapshot.tasks.find((t) => t.id === params.id);
      const first = target
        ? `Updated task ${formatTaskLine(target)}`
        : `Updated task #${params.id}`;
      return `${first}\n${progressLine(snapshot)}`;
    }
    case "delete": {
      return `Deleted task #${params.id}\n${progressLine(snapshot)}`;
    }
    case "get": {
      const target = snapshot.tasks.find((t) => t.id === params.id);
      if (!target) {
        return `Task #${params.id} not found\n${progressLine(snapshot)}`;
      }
      return `Task ${formatTaskLine(target)}\n${progressLine(snapshot)}`;
    }
    case "list": {
      return formatTodoListText(snapshot);
    }
    case "clear": {
      return `Cleared all tasks.\n${progressLine(snapshot)}`;
    }
  }
}

/** Full `/todos` table as plain text lines (no ANSI). */
export function formatTodoListLines(snapshotInput: TodoSnapshot): string[] {
  const snapshot = requireValidSnapshot(snapshotInput);
  if (snapshot.tasks.length === 0) {
    return ["Todo list is empty (0/0 completed)."];
  }
  const header = `Todo list (${completedCount(snapshot)}/${snapshot.tasks.length} completed):`;
  return [header, ...snapshot.tasks.map((task) => formatTaskLine(task))];
}

/** Full `/todos` table as one newline-joined string. */
export function formatTodoListText(snapshotInput: TodoSnapshot): string {
  return formatTodoListLines(snapshotInput).join("\n");
}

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

function normalizeMaxVisible(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return 3;
}

export function summarizeTodoProgress(
  snapshotInput: TodoSnapshot,
  maxVisible: number = 3,
): TodoProgressSummary {
  const snapshot = requireValidSnapshot(snapshotInput);
  const limit = normalizeMaxVisible(maxVisible);

  let completed = 0;
  let pending = 0;
  let inProgress = 0;
  const inProgressTasks: TodoTask[] = [];
  const pendingTasks: TodoTask[] = [];
  for (const task of snapshot.tasks) {
    if (task.status === "completed") {
      completed++;
    } else if (task.status === "in_progress") {
      inProgress++;
      inProgressTasks.push(cloneTask(task));
    } else {
      pending++;
      pendingTasks.push(cloneTask(task));
    }
  }

  const incomplete = [...inProgressTasks, ...pendingTasks];
  const visible = incomplete.slice(0, limit);
  const total = snapshot.tasks.length;

  return {
    total,
    completed,
    pending,
    inProgress,
    isEmpty: total === 0,
    allCompleted: total > 0 && completed === total,
    hasIncomplete: incomplete.length > 0,
    incomplete,
    visible,
    hiddenCount: incomplete.length - visible.length,
  };
}

// East Asian wide code points (enough for CJK, Hangul, fullwidth forms,
// common emoji and supplementary CJK).
function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function charWidth(cp: number): number {
  if (cp >= 0x0300 && cp <= 0x036f) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of Array.from(text)) {
    width += charWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";
  const target = maxWidth - 1;
  let used = 0;
  let out = "";
  for (const ch of Array.from(text)) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (used + w > target) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/** Truncate plain text to a terminal cell width, counting CJK wide characters as two cells. */
export function truncateTodoLine(text: string, maxWidth: number): string {
  return truncateToWidth(text, maxWidth);
}

export interface TodoProgressFormatOptions {
  maxVisible?: number;
  maxWidth?: number;
}

/**
 * Plain-text progress lines for the RPC/widget projection (no ANSI).
 * Returns `undefined` when the widget should be withdrawn: empty, all done,
 * missing/invalid snapshot (stale/cleared state).
 */
export function formatTodoProgressLines(
  snapshotInput: TodoSnapshot | null | undefined,
  options: TodoProgressFormatOptions = {},
): string[] | undefined {
  if (snapshotInput === null || snapshotInput === undefined) return undefined;
  const valid = validateTodoSnapshot(snapshotInput);
  if (!valid.ok) return undefined;
  const snapshot = valid.snapshot;

  const summary = summarizeTodoProgress(snapshot, options.maxVisible ?? 3);
  if (summary.isEmpty || !summary.hasIncomplete) return undefined;

  const lines: string[] = [
    `Todos: ${summary.completed}/${summary.total} completed`,
  ];
  for (const task of summary.visible) {
    const active =
      task.activeForm !== undefined ? ` (active: ${task.activeForm})` : "";
    lines.push(`  #${task.id} [${task.status}] ${task.subject}${active}`);
  }
  if (summary.hiddenCount > 0) {
    lines.push(`  ... ${summary.hiddenCount} more`);
  }

  const maxWidth = options.maxWidth;
  if (
    typeof maxWidth === "number" &&
    Number.isFinite(maxWidth) &&
    maxWidth >= 1
  ) {
    const width = Math.floor(maxWidth);
    return lines.map((line) => truncateToWidth(line, width));
  }
  return lines;
}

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
export function paginateTodoLines(
  lines: readonly string[],
  page: number,
  pageSize: number,
): TodoPage {
  const all = Array.isArray(lines) ? lines.slice() : [];
  const size =
    typeof pageSize === "number" && Number.isFinite(pageSize) && pageSize >= 1
      ? Math.floor(pageSize)
      : 1;
  const pageCount = Math.max(1, Math.ceil(all.length / size));

  let current =
    typeof page === "number" && Number.isFinite(page)
      ? Math.trunc(page)
      : 0;
  if (current < 0) current = 0;
  if (current > pageCount - 1) current = pageCount - 1;

  const start = current * size;
  const end = Math.min(all.length, start + size);
  return {
    lines: all.slice(start, end),
    page: current,
    pageCount,
    total: all.length,
    start,
    end,
    hasPrevious: current > 0,
    hasNext: current < pageCount - 1,
  };
}

// ---------------------------------------------------------------------------
// External read-only contract helpers
// ---------------------------------------------------------------------------

function hasDetailsError(details: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(details, "error")) return false;
  const error = details.error;
  if (error === undefined || error === null || error === false || error === "") {
    return false;
  }
  if (typeof error === "string") return error.trim().length > 0;
  return true;
}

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
export function toRpivTodoEvent(details: unknown): RpivTodoEvent | null {
  if (!isRecord(details)) return null;
  if (hasDetailsError(details)) return null;

  const action = details.action;
  if (!isTodoAction(action)) return null;

  const params = details.params;
  if (!isRecord(params)) return null;
  if (params.action !== action) return null;

  const rawTasks = details.tasks;
  if (!Array.isArray(rawTasks)) return null;

  const items: RpivTodoItem[] = [];
  for (const raw of rawTasks) {
    if (!isRecord(raw)) return null;
    if (raw.deleted) continue;

    const id = raw.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      return null;
    }
    const subject = raw.subject;
    if (typeof subject !== "string" || subject.trim().length === 0) {
      return null;
    }
    const status = raw.status;
    if (!isTodoStatus(status)) return null;
    if (raw.activeForm !== undefined && typeof raw.activeForm !== "string") {
      return null;
    }

    const item: RpivTodoItem = {
      id: String(id),
      text: subject,
      status,
      completed: status === "completed",
    };
    if (typeof raw.activeForm === "string") {
      item.activeForm = raw.activeForm;
    }
    items.push(item);
  }

  return { action, items };
}

/**
 * Map a Pi realtime tool result event or a history toolResult message to the
 * same `rpiv-todo` event. Requires exact toolName `todo`, a completed run,
 * no error, and object details; running/failed results return `null`.
 */
export function mapPiTodoToolResult(input: unknown): RpivTodoEvent | null {
  if (!isRecord(input)) return null;
  if (input.toolName !== "todo") return null;
  if (input.role !== undefined && input.role !== "toolResult") return null;

  const result = isRecord(input.result) ? input.result : undefined;
  if (input.isError === true || result?.isError === true) return null;

  if (input.status !== undefined && input.status !== "completed") return null;
  if (result?.status !== undefined && result.status !== "completed") return null;

  let details: unknown;
  if (Object.prototype.hasOwnProperty.call(input, "details")) {
    details = input.details;
  } else if (result && Object.prototype.hasOwnProperty.call(result, "details")) {
    details = result.details;
  } else {
    return null;
  }
  return toRpivTodoEvent(details);
}

export interface ExternalTodoViewItem {
  id: number;
  content: string;
  status: TodoStatus;
  priority?: TodoPriority;
  activeForm?: string;
}

function firstNonEmptyString(values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/**
 * Read-only Pi App / Percho style `todos` view parser.
 * Accepts a details object (`todos` array) or a bare array. Content falls
 * back across `content`, `text`, `subject`, `title`; status falls back to
 * `done` boolean. Unreadable rows are filtered out; unparseable input (`null`)
 * is distinct from an empty list (`[]`). Never writes state.
 */
export function readExternalTodosView(
  input: unknown,
): ExternalTodoViewItem[] | null {
  let rows: unknown[];
  if (Array.isArray(input)) {
    rows = input;
  } else if (isRecord(input) && Array.isArray(input.todos)) {
    rows = input.todos;
  } else {
    return null;
  }

  const out: ExternalTodoViewItem[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;

    let id: number | undefined;
    if (
      typeof row.id === "number" &&
      Number.isSafeInteger(row.id) &&
      row.id > 0
    ) {
      id = row.id;
    } else if (typeof row.id === "string" && /^[1-9][0-9]*$/.test(row.id)) {
      const parsed = Number(row.id);
      if (Number.isSafeInteger(parsed)) id = parsed;
    }
    if (id === undefined) continue;

    const content = firstNonEmptyString([
      row.content,
      row.text,
      row.subject,
      row.title,
    ]);
    if (content === undefined) continue;

    let status: TodoStatus | undefined;
    if (isTodoStatus(row.status)) {
      status = row.status;
    } else if (typeof row.done === "boolean") {
      status = row.done ? "completed" : "pending";
    }
    if (status === undefined) continue;

    const item: ExternalTodoViewItem = { id, content, status };
    if (isTodoPriority(row.priority)) item.priority = row.priority;
    if (typeof row.activeForm === "string" && row.activeForm.length > 0) {
      item.activeForm = row.activeForm;
    }
    out.push(item);
  }
  return out;
}
