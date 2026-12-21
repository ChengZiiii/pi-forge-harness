/**
 * todo/projection.ts — Pure, read-only projections of a todo snapshot.
 *
 * Every function derives its output from the single canonical snapshot (or
 * from explicitly passed inputs) without reading/writing sessions, mutating
 * inputs, or sharing mutable references. No product state lives here.
 */
import { isTodoAction, isTodoPriority, isTodoStatus, normalizeTodoActionParams, validateTodoSnapshot, } from "./state.js";
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function cloneTask(task) {
    const copy = {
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
function cloneParams(params) {
    return { ...params };
}
function requireValidSnapshot(snapshot) {
    const result = validateTodoSnapshot(snapshot);
    if (!result.ok)
        throw result.error;
    return result.snapshot;
}
function requireNormalizedParams(params) {
    const result = normalizeTodoActionParams(params);
    if (!result.ok)
        throw result.error;
    return result.params;
}
function completedCount(snapshot) {
    let count = 0;
    for (const task of snapshot.tasks) {
        if (task.status === "completed")
            count++;
    }
    return count;
}
function formatTaskLine(task) {
    const active = task.activeForm !== undefined ? ` (active: ${task.activeForm})` : "";
    return `#${task.id} [${task.status}, ${task.priority}] ${task.subject}${active}`;
}
function progressLine(snapshot) {
    const done = completedCount(snapshot);
    return `Progress: ${done}/${snapshot.tasks.length} completed`;
}
/**
 * Encode a successful action into the canonical v1 details payload.
 * `tasks` is copied verbatim; `todos` is derived in the same order.
 */
export function encodeTodoDetails(actionParams, snapshotInput) {
    const params = requireNormalizedParams(actionParams);
    const snapshot = requireValidSnapshot(snapshotInput);
    const tasks = snapshot.tasks.map((task) => cloneTask(task));
    const todos = snapshot.tasks.map((task) => ({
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
export function formatTodoResultText(actionParams, snapshotInput) {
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
export function formatTodoListLines(snapshotInput) {
    const snapshot = requireValidSnapshot(snapshotInput);
    if (snapshot.tasks.length === 0) {
        return ["Todo list is empty (0/0 completed)."];
    }
    const header = `Todo list (${completedCount(snapshot)}/${snapshot.tasks.length} completed):`;
    return [header, ...snapshot.tasks.map((task) => formatTaskLine(task))];
}
/** Full `/todos` table as one newline-joined string. */
export function formatTodoListText(snapshotInput) {
    return formatTodoListLines(snapshotInput).join("\n");
}
function normalizeMaxVisible(value) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
    }
    return 3;
}
export function summarizeTodoProgress(snapshotInput, maxVisible = 3) {
    const snapshot = requireValidSnapshot(snapshotInput);
    const limit = normalizeMaxVisible(maxVisible);
    let completed = 0;
    let pending = 0;
    let inProgress = 0;
    const inProgressTasks = [];
    const pendingTasks = [];
    for (const task of snapshot.tasks) {
        if (task.status === "completed") {
            completed++;
        }
        else if (task.status === "in_progress") {
            inProgress++;
            inProgressTasks.push(cloneTask(task));
        }
        else {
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
function isWideCodePoint(cp) {
    return ((cp >= 0x1100 && cp <= 0x115f) ||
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
        (cp >= 0x20000 && cp <= 0x3fffd));
}
function charWidth(cp) {
    if (cp >= 0x0300 && cp <= 0x036f)
        return 0;
    return isWideCodePoint(cp) ? 2 : 1;
}
function displayWidth(text) {
    let width = 0;
    for (const ch of Array.from(text)) {
        width += charWidth(ch.codePointAt(0) ?? 0);
    }
    return width;
}
function truncateToWidth(text, maxWidth) {
    if (maxWidth <= 0)
        return "";
    if (displayWidth(text) <= maxWidth)
        return text;
    if (maxWidth === 1)
        return "…";
    const target = maxWidth - 1;
    let used = 0;
    let out = "";
    for (const ch of Array.from(text)) {
        const w = charWidth(ch.codePointAt(0) ?? 0);
        if (used + w > target)
            break;
        out += ch;
        used += w;
    }
    return `${out}…`;
}
/** Truncate plain text to a terminal cell width, counting CJK wide characters as two cells. */
export function truncateTodoLine(text, maxWidth) {
    return truncateToWidth(text, maxWidth);
}
/**
 * Plain-text progress lines for the RPC/widget projection (no ANSI).
 * Returns `undefined` when the widget should be withdrawn: empty, all done,
 * missing/invalid snapshot (stale/cleared state).
 */
export function formatTodoProgressLines(snapshotInput, options = {}) {
    if (snapshotInput === null || snapshotInput === undefined)
        return undefined;
    const valid = validateTodoSnapshot(snapshotInput);
    if (!valid.ok)
        return undefined;
    const snapshot = valid.snapshot;
    const summary = summarizeTodoProgress(snapshot, options.maxVisible ?? 3);
    if (summary.isEmpty || !summary.hasIncomplete)
        return undefined;
    const lines = [
        `Todos: ${summary.completed}/${summary.total} completed`,
    ];
    for (const task of summary.visible) {
        const active = task.activeForm !== undefined ? ` (active: ${task.activeForm})` : "";
        lines.push(`  #${task.id} [${task.status}] ${task.subject}${active}`);
    }
    if (summary.hiddenCount > 0) {
        lines.push(`  ... ${summary.hiddenCount} more`);
    }
    const maxWidth = options.maxWidth;
    if (typeof maxWidth === "number" &&
        Number.isFinite(maxWidth) &&
        maxWidth >= 1) {
        const width = Math.floor(maxWidth);
        return lines.map((line) => truncateToWidth(line, width));
    }
    return lines;
}
/** Paginate arbitrary plain-text lines without mutating the input array. */
export function paginateTodoLines(lines, page, pageSize) {
    const all = Array.isArray(lines) ? lines.slice() : [];
    const size = typeof pageSize === "number" && Number.isFinite(pageSize) && pageSize >= 1
        ? Math.floor(pageSize)
        : 1;
    const pageCount = Math.max(1, Math.ceil(all.length / size));
    let current = typeof page === "number" && Number.isFinite(page)
        ? Math.trunc(page)
        : 0;
    if (current < 0)
        current = 0;
    if (current > pageCount - 1)
        current = pageCount - 1;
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
function hasDetailsError(details) {
    if (!Object.prototype.hasOwnProperty.call(details, "error"))
        return false;
    const error = details.error;
    if (error === undefined || error === null || error === false || error === "") {
        return false;
    }
    if (typeof error === "string")
        return error.trim().length > 0;
    return true;
}
/**
 * Paseo 0.21.3 `rpiv-todo` rule mapping for the `details` payload:
 * requires a valid `action` and `params.action`, a `tasks` array, ignores
 * `source`/`version`/`priority` extras, filters `deleted` rows, and emits
 * string IDs with `{id, text, status, completed, activeForm?}`.
 * Returns `null` when the payload must not be treated as a todo event.
 */
export function toRpivTodoEvent(details) {
    if (!isRecord(details))
        return null;
    if (hasDetailsError(details))
        return null;
    const action = details.action;
    if (!isTodoAction(action))
        return null;
    const params = details.params;
    if (!isRecord(params))
        return null;
    if (params.action !== action)
        return null;
    const rawTasks = details.tasks;
    if (!Array.isArray(rawTasks))
        return null;
    const items = [];
    for (const raw of rawTasks) {
        if (!isRecord(raw))
            return null;
        if (raw.deleted)
            continue;
        const id = raw.id;
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
            return null;
        }
        const subject = raw.subject;
        if (typeof subject !== "string" || subject.trim().length === 0) {
            return null;
        }
        const status = raw.status;
        if (!isTodoStatus(status))
            return null;
        if (raw.activeForm !== undefined && typeof raw.activeForm !== "string") {
            return null;
        }
        const item = {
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
export function mapPiTodoToolResult(input) {
    if (!isRecord(input))
        return null;
    if (input.toolName !== "todo")
        return null;
    if (input.role !== undefined && input.role !== "toolResult")
        return null;
    const result = isRecord(input.result) ? input.result : undefined;
    if (input.isError === true || result?.isError === true)
        return null;
    if (input.status !== undefined && input.status !== "completed")
        return null;
    if (result?.status !== undefined && result.status !== "completed")
        return null;
    let details;
    if (Object.prototype.hasOwnProperty.call(input, "details")) {
        details = input.details;
    }
    else if (result && Object.prototype.hasOwnProperty.call(result, "details")) {
        details = result.details;
    }
    else {
        return null;
    }
    return toRpivTodoEvent(details);
}
function firstNonEmptyString(values) {
    for (const value of values) {
        if (typeof value === "string" && value.trim().length > 0)
            return value;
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
export function readExternalTodosView(input) {
    let rows;
    if (Array.isArray(input)) {
        rows = input;
    }
    else if (isRecord(input) && Array.isArray(input.todos)) {
        rows = input.todos;
    }
    else {
        return null;
    }
    const out = [];
    for (const row of rows) {
        if (!isRecord(row))
            continue;
        let id;
        if (typeof row.id === "number" &&
            Number.isSafeInteger(row.id) &&
            row.id > 0) {
            id = row.id;
        }
        else if (typeof row.id === "string" && /^[1-9][0-9]*$/.test(row.id)) {
            const parsed = Number(row.id);
            if (Number.isSafeInteger(parsed))
                id = parsed;
        }
        if (id === undefined)
            continue;
        const content = firstNonEmptyString([
            row.content,
            row.text,
            row.subject,
            row.title,
        ]);
        if (content === undefined)
            continue;
        let status;
        if (isTodoStatus(row.status)) {
            status = row.status;
        }
        else if (typeof row.done === "boolean") {
            status = row.done ? "completed" : "pending";
        }
        if (status === undefined)
            continue;
        const item = { id, content, status };
        if (isTodoPriority(row.priority))
            item.priority = row.priority;
        if (typeof row.activeForm === "string" && row.activeForm.length > 0) {
            item.activeForm = row.activeForm;
        }
        out.push(item);
    }
    return out;
}
