/**
 * todo/state.ts — Pure, immutable state machine for the todo list.
 *
 * A snapshot is `{ tasks, nextId }`. Every successful mutation returns a new,
 * deeply frozen snapshot; failures never mutate the input, consume an ID, or
 * partially write state.
 */
export const TODO_STATUSES = ["pending", "in_progress", "completed"];
export const TODO_PRIORITIES = ["high", "medium", "low"];
export const TODO_ACTION_NAMES = [
    "create",
    "update",
    "get",
    "delete",
    "list",
    "clear",
];
export const TODO_MAX_TASKS = 100;
export const TODO_TEXT_MAX_CODE_POINTS = 200;
export class TodoError extends Error {
    code;
    details;
    constructor(code, message, details) {
        super(message);
        this.name = "TodoError";
        this.code = code;
        if (details) {
            this.details = Object.freeze({ ...details });
        }
    }
}
// Forbidden in subject/activeForm: C0, DEL, C1, line/paragraph separators,
// and Unicode bidi control characters.
const FORBIDDEN_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;
const ALLOWED_KEYS = {
    create: ["action", "subject", "status", "priority", "activeForm"],
    update: ["action", "id", "subject", "priority", "status", "activeForm"],
    get: ["action", "id"],
    delete: ["action", "id"],
    list: ["action"],
    clear: ["action"],
};
const SNAPSHOT_KEYS = ["tasks", "nextId"];
const TASK_KEYS = ["id", "subject", "status", "priority", "activeForm"];
export function isTodoAction(value) {
    return (typeof value === "string" &&
        TODO_ACTION_NAMES.includes(value));
}
export function isTodoStatus(value) {
    return (typeof value === "string" &&
        TODO_STATUSES.includes(value));
}
export function isTodoPriority(value) {
    return (typeof value === "string" &&
        TODO_PRIORITIES.includes(value));
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isPositiveSafeInteger(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function fail(code, message, details) {
    return { ok: false, error: new TodoError(code, message, details) };
}
function validateTodoText(value, field) {
    const code = field === "subject" ? "invalid_subject" : "invalid_active_form";
    if (typeof value !== "string") {
        return fail(code, `${field} must be a string`);
    }
    if (FORBIDDEN_TEXT.test(value)) {
        return fail(code, `${field} must not contain control characters or line breaks`);
    }
    const trimmed = value.trim();
    const codePoints = Array.from(trimmed).length;
    if (codePoints < 1 || codePoints > TODO_TEXT_MAX_CODE_POINTS) {
        return fail(code, `${field} must be 1-${TODO_TEXT_MAX_CODE_POINTS} Unicode code points after trimming`);
    }
    return { ok: true, value: trimmed };
}
function validateId(value) {
    if (!isPositiveSafeInteger(value)) {
        return fail("invalid_id", "id must be a positive safe integer");
    }
    return { ok: true, value };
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
    return Object.freeze(copy);
}
function freezeSnapshot(tasks, nextId) {
    const copied = tasks.map(cloneTask);
    return Object.freeze({
        tasks: Object.freeze(copied),
        nextId,
    });
}
export function createEmptyTodoSnapshot() {
    return freezeSnapshot([], 1);
}
/**
 * Validate and normalize an action request independent of any snapshot.
 * Unknown keys, unknown actions, invalid ids/enums/text, and empty updates
 * are all rejected here.
 */
export function normalizeTodoActionParams(input) {
    if (!isRecord(input)) {
        return fail("invalid_params", "todo parameters must be an object");
    }
    const actionRaw = input.action;
    if (!isTodoAction(actionRaw)) {
        return fail("unknown_action", "Missing or unknown todo action");
    }
    const action = actionRaw;
    const allowed = new Set(ALLOWED_KEYS[action]);
    for (const key of Object.keys(input)) {
        if (!allowed.has(key)) {
            return fail("unknown_key", `Unexpected parameter: ${key}`, { key });
        }
    }
    switch (action) {
        case "create": {
            const subject = validateTodoText(input.subject, "subject");
            if (!subject.ok)
                return subject;
            let status = "pending";
            if (input.status !== undefined) {
                if (!isTodoStatus(input.status)) {
                    return fail("invalid_status", "status must be one of pending, in_progress, completed");
                }
                status = input.status;
            }
            let priority = "medium";
            if (input.priority !== undefined) {
                if (!isTodoPriority(input.priority)) {
                    return fail("invalid_priority", "priority must be one of high, medium, low");
                }
                priority = input.priority;
            }
            let activeForm;
            if (input.activeForm !== undefined) {
                const parsed = validateTodoText(input.activeForm, "activeForm");
                if (!parsed.ok)
                    return parsed;
                activeForm = parsed.value;
            }
            const params = Object.freeze({
                action: "create",
                subject: subject.value,
                status,
                priority,
                ...(activeForm !== undefined ? { activeForm } : {}),
            });
            return { ok: true, action, params };
        }
        case "update": {
            const id = validateId(input.id);
            if (!id.ok)
                return id;
            let subject;
            let status;
            let priority;
            let activeForm;
            let providedCount = 0;
            if (input.subject !== undefined) {
                const parsed = validateTodoText(input.subject, "subject");
                if (!parsed.ok)
                    return parsed;
                subject = parsed.value;
                providedCount++;
            }
            if (input.priority !== undefined) {
                if (!isTodoPriority(input.priority)) {
                    return fail("invalid_priority", "priority must be one of high, medium, low");
                }
                priority = input.priority;
                providedCount++;
            }
            if (input.status !== undefined) {
                if (!isTodoStatus(input.status)) {
                    return fail("invalid_status", "status must be one of pending, in_progress, completed");
                }
                status = input.status;
                providedCount++;
            }
            if (input.activeForm !== undefined) {
                const parsed = validateTodoText(input.activeForm, "activeForm");
                if (!parsed.ok)
                    return parsed;
                activeForm = parsed.value;
                providedCount++;
            }
            if (providedCount === 0) {
                return fail("empty_update", "update requires at least one of subject, priority, status, activeForm");
            }
            const params = Object.freeze({
                action: "update",
                id: id.value,
                ...(subject !== undefined ? { subject } : {}),
                ...(priority !== undefined ? { priority } : {}),
                ...(status !== undefined ? { status } : {}),
                ...(activeForm !== undefined ? { activeForm } : {}),
            });
            return { ok: true, action, params };
        }
        case "get": {
            const id = validateId(input.id);
            if (!id.ok)
                return id;
            const params = Object.freeze({
                action: "get",
                id: id.value,
            });
            return { ok: true, action, params };
        }
        case "delete": {
            const id = validateId(input.id);
            if (!id.ok)
                return id;
            const params = Object.freeze({
                action: "delete",
                id: id.value,
            });
            return { ok: true, action, params };
        }
        case "list": {
            const params = Object.freeze({ action: "list" });
            return { ok: true, action, params };
        }
        case "clear": {
            const params = Object.freeze({
                action: "clear",
            });
            return { ok: true, action, params };
        }
    }
}
function invalidSnapshot(message) {
    return fail("invalid_snapshot", message);
}
/**
 * Validate a canonical v1 snapshot `{ tasks, nextId }`.
 * Returns a fresh, deeply frozen copy on success.
 */
export function validateTodoSnapshot(input) {
    if (!isRecord(input)) {
        return invalidSnapshot("snapshot must be an object");
    }
    for (const key of Object.keys(input)) {
        if (!SNAPSHOT_KEYS.includes(key)) {
            return invalidSnapshot(`snapshot has unexpected field: ${key}`);
        }
    }
    if (!Array.isArray(input.tasks)) {
        return invalidSnapshot("snapshot tasks must be an array");
    }
    if (input.tasks.length > TODO_MAX_TASKS) {
        return invalidSnapshot(`snapshot exceeds the maximum of ${TODO_MAX_TASKS} tasks`);
    }
    if (!isPositiveSafeInteger(input.nextId)) {
        return invalidSnapshot("snapshot nextId must be a positive safe integer");
    }
    const nextId = input.nextId;
    const tasks = [];
    let previousId = 0;
    let inProgressId;
    const allowedTaskKeys = new Set(TASK_KEYS);
    for (let i = 0; i < input.tasks.length; i++) {
        const raw = input.tasks[i];
        if (!isRecord(raw)) {
            return invalidSnapshot(`snapshot task at index ${i} must be an object`);
        }
        for (const key of Object.keys(raw)) {
            if (!allowedTaskKeys.has(key)) {
                return invalidSnapshot(`snapshot task at index ${i} has unexpected field: ${key}`);
            }
        }
        const id = raw.id;
        if (!isPositiveSafeInteger(id)) {
            return invalidSnapshot(`snapshot task at index ${i} id must be a positive safe integer`);
        }
        if (id <= previousId) {
            return invalidSnapshot("snapshot task ids must be unique and in ascending creation order");
        }
        previousId = id;
        const subject = validateTodoText(raw.subject, "subject");
        if (!subject.ok) {
            return invalidSnapshot(`snapshot task #${id} subject is invalid: ${subject.error.message}`);
        }
        if (subject.value !== raw.subject) {
            return invalidSnapshot(`snapshot task #${id} subject must not have leading or trailing whitespace`);
        }
        if (!isTodoStatus(raw.status)) {
            return invalidSnapshot(`snapshot task #${id} status must be pending, in_progress, or completed`);
        }
        if (!isTodoPriority(raw.priority)) {
            return invalidSnapshot(`snapshot task #${id} priority must be high, medium, or low`);
        }
        let activeForm;
        if (raw.activeForm !== undefined) {
            const parsed = validateTodoText(raw.activeForm, "activeForm");
            if (!parsed.ok) {
                return invalidSnapshot(`snapshot task #${id} activeForm is invalid: ${parsed.error.message}`);
            }
            if (parsed.value !== raw.activeForm) {
                return invalidSnapshot(`snapshot task #${id} activeForm must not have leading or trailing whitespace`);
            }
            activeForm = parsed.value;
        }
        if (raw.status === "in_progress") {
            if (inProgressId !== undefined) {
                return invalidSnapshot("snapshot must contain at most one in_progress task");
            }
            inProgressId = id;
        }
        const task = {
            id,
            subject: subject.value,
            status: raw.status,
            priority: raw.priority,
            ...(activeForm !== undefined ? { activeForm } : {}),
        };
        tasks.push(task);
    }
    if (nextId <= previousId) {
        return invalidSnapshot("snapshot nextId must be greater than the largest task id");
    }
    return { ok: true, snapshot: freezeSnapshot(tasks, nextId) };
}
function abortedFailure() {
    return fail("aborted", "Operation aborted before commit");
}
function conflictFailure(existingId, settingId) {
    const message = settingId === undefined
        ? `Cannot create an in_progress task: task #${existingId} is already in progress`
        : `Cannot set task #${settingId} to in_progress: task #${existingId} is already in progress`;
    return fail("in_progress_conflict", message, { existingId });
}
function taskNotFound(id) {
    return fail("not_found", `Task #${id} not found`, { id });
}
/**
 * Apply one todo action to a snapshot.
 * Returns an immutable new snapshot on success, or a structured error.
 */
export function applyTodoAction(snapshotInput, paramsInput, options = {}) {
    if (options.signal?.aborted) {
        return abortedFailure();
    }
    const snapshotResult = validateTodoSnapshot(snapshotInput);
    if (!snapshotResult.ok) {
        return snapshotResult;
    }
    const snapshot = snapshotResult.snapshot;
    const normalized = normalizeTodoActionParams(paramsInput);
    if (!normalized.ok) {
        return normalized;
    }
    const params = normalized.params;
    if (options.signal?.aborted) {
        return abortedFailure();
    }
    switch (params.action) {
        case "create": {
            if (snapshot.tasks.length >= TODO_MAX_TASKS) {
                return fail("capacity_exceeded", `Todo list is limited to ${TODO_MAX_TASKS} tasks`);
            }
            if (params.status === "in_progress") {
                const existing = snapshot.tasks.find((t) => t.status === "in_progress");
                if (existing) {
                    return conflictFailure(existing.id);
                }
            }
            if (snapshot.nextId >= Number.MAX_SAFE_INTEGER) {
                return fail("next_id_overflow", "Cannot create a task: nextId would exceed the safe integer range");
            }
            const newTask = {
                id: snapshot.nextId,
                subject: params.subject,
                status: params.status,
                priority: params.priority,
                ...(params.activeForm !== undefined
                    ? { activeForm: params.activeForm }
                    : {}),
            };
            const nextSnapshot = freezeSnapshot([...snapshot.tasks, newTask], snapshot.nextId + 1);
            return {
                ok: true,
                action: params.action,
                params,
                snapshot: nextSnapshot,
                task: cloneTask(newTask),
            };
        }
        case "update": {
            const targetIndex = snapshot.tasks.findIndex((t) => t.id === params.id);
            if (targetIndex === -1) {
                return taskNotFound(params.id);
            }
            const target = snapshot.tasks[targetIndex];
            if (params.status === "in_progress") {
                const existing = snapshot.tasks.find((t) => t.status === "in_progress" && t.id !== target.id);
                if (existing) {
                    return conflictFailure(existing.id, target.id);
                }
            }
            const activeForm = params.activeForm !== undefined ? params.activeForm : target.activeForm;
            const updated = {
                id: target.id,
                subject: params.subject ?? target.subject,
                status: params.status ?? target.status,
                priority: params.priority ?? target.priority,
                ...(activeForm !== undefined ? { activeForm } : {}),
            };
            const tasks = snapshot.tasks.slice();
            tasks[targetIndex] = updated;
            const nextSnapshot = freezeSnapshot(tasks, snapshot.nextId);
            return {
                ok: true,
                action: params.action,
                params,
                snapshot: nextSnapshot,
                task: cloneTask(updated),
            };
        }
        case "get": {
            const target = snapshot.tasks.find((t) => t.id === params.id);
            if (!target) {
                return taskNotFound(params.id);
            }
            return {
                ok: true,
                action: params.action,
                params,
                snapshot,
                task: cloneTask(target),
            };
        }
        case "delete": {
            const targetIndex = snapshot.tasks.findIndex((t) => t.id === params.id);
            if (targetIndex === -1) {
                return taskNotFound(params.id);
            }
            const target = snapshot.tasks[targetIndex];
            const remaining = snapshot.tasks.filter((t) => t.id !== params.id);
            const nextSnapshot = freezeSnapshot(remaining, snapshot.nextId);
            return {
                ok: true,
                action: params.action,
                params,
                snapshot: nextSnapshot,
                task: cloneTask(target),
            };
        }
        case "list": {
            return {
                ok: true,
                action: params.action,
                params,
                snapshot,
            };
        }
        case "clear": {
            const nextSnapshot = freezeSnapshot([], snapshot.nextId);
            return {
                ok: true,
                action: params.action,
                params,
                snapshot: nextSnapshot,
            };
        }
    }
}
