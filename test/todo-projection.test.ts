import { describe, expect, it } from "vitest";
import {
  applyTodoAction,
  createEmptyTodoSnapshot,
  TodoError,
  type TodoActionParams,
  type TodoSnapshot,
  type TodoTask,
} from "../src/todo/state.js";
import {
  encodeTodoDetails,
  formatTodoListLines,
  formatTodoListText,
  formatTodoProgressLines,
  formatTodoResultText,
  mapPiTodoToolResult,
  paginateTodoLines,
  readExternalTodosView,
  summarizeTodoProgress,
  toRpivTodoEvent,
} from "../src/todo/projection.js";
import { decodeTodoDetails, recoverTodoFromBranch } from "../src/todo/replay.js";

const fixture: TodoSnapshot = {
  tasks: [
    { id: 1, subject: "Alpha", status: "completed", priority: "high", activeForm: "Doing Alpha" },
    { id: 2, subject: "Beta", status: "pending", priority: "medium" },
    { id: 3, subject: "Gamma", status: "in_progress", priority: "low", activeForm: "Doing Gamma" },
    { id: 4, subject: "Delta", status: "pending", priority: "high" },
    { id: 5, subject: "Epsilon", status: "pending", priority: "low" },
  ],
  nextId: 6,
};

const ANSI_RE = /\u001b\[/;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function applyOk(snapshot: TodoSnapshot, params: unknown) {
  const result = applyTodoAction(snapshot, params);
  if (!result.ok) throw result.error;
  return result;
}

function testDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

function testOnlyTodoView(snapshot: TodoSnapshot): string {
  return snapshot.tasks
    .slice()
    .reverse()
    .map((t) => `${t.id}:${t.status}:${t.subject}`)
    .join("|");
}

describe("encodeTodoDetails", () => {
  it("encodes the canonical v1 details with same-order todos", () => {
    const params: TodoActionParams = { action: "get", id: 2 };
    const details = encodeTodoDetails(params, deepFreeze(fixture));

    expect(Object.keys(details)).toEqual([
      "source",
      "version",
      "action",
      "params",
      "nextId",
      "tasks",
      "todos",
    ]);
    expect(details.source).toBe("pi-forge");
    expect(details.version).toBe(1);
    expect(details.action).toBe("get");
    expect(details.params).toEqual({ action: "get", id: 2 });
    expect(details.nextId).toBe(6);
    expect(details.tasks).toEqual(fixture.tasks);
    expect(details.todos).toEqual([
      { id: 1, content: "Alpha", status: "completed", priority: "high" },
      { id: 2, content: "Beta", status: "pending", priority: "medium" },
      { id: 3, content: "Gamma", status: "in_progress", priority: "low" },
      { id: 4, content: "Delta", status: "pending", priority: "high" },
      { id: 5, content: "Epsilon", status: "pending", priority: "low" },
    ]);
    expect(details.todos.every((t) => Object.keys(t).length === 4)).toBe(true);
    expect("activeForm" in details.todos[0]).toBe(false);
  });

  it("does not emit deleted tasks and does not share mutable references", () => {
    let snapshot = createEmptyTodoSnapshot();
    snapshot = applyOk(snapshot, { action: "create", subject: "Keep1" }).snapshot;
    snapshot = applyOk(snapshot, { action: "create", subject: "Remove" }).snapshot;
    snapshot = applyOk(snapshot, { action: "create", subject: "Keep2" }).snapshot;
    const deleted = applyOk(snapshot, { action: "delete", id: 2 });
    const details = encodeTodoDetails(deleted.params, deleted.snapshot);
    expect(details.tasks.map((t) => t.id)).toEqual([1, 3]);
    expect(details.todos.map((t) => t.id)).toEqual([1, 3]);
    expect(details.nextId).toBe(4);

    const mutable: TodoSnapshot = {
      tasks: [{ id: 1, subject: "Original", status: "pending", priority: "medium" }],
      nextId: 2,
    };
    const encoded = encodeTodoDetails({ action: "list" }, mutable);
    expect(encoded.tasks[0]).not.toBe(mutable.tasks[0]);
    expect(encoded.todos[0]).not.toBe(mutable.tasks[0]);
    (encoded.tasks[0] as { subject: string }).subject = "Mutated";
    expect(mutable.tasks[0].subject).toBe("Original");
    expect(encodeTodoDetails({ action: "list" }, mutable).tasks[0].subject).toBe(
      "Original",
    );
  });
});

describe("formatTodoResultText", () => {
  it("includes IDs, targets, and progress for every action", () => {
    let snapshot = createEmptyTodoSnapshot();
    const created = applyOk(snapshot, {
      action: "create",
      subject: "Write tests",
      activeForm: "Writing tests",
    });
    snapshot = created.snapshot;
    const createdText = formatTodoResultText(created.params, snapshot);
    expect(createdText).toContain("Created task #1");
    expect(createdText).toContain("Write tests");
    expect(createdText).toContain("Progress: 0/1 completed");

    const listed = applyOk(snapshot, { action: "list" });
    const second = applyOk(listed.snapshot, { action: "create", subject: "Second" });
    snapshot = second.snapshot;

    const listText = formatTodoResultText(listed.params, snapshot);
    expect(listText).toContain("#1");
    expect(listText).toContain("Write tests");
    expect(listText).toContain("#2");
    expect(listText).toContain("Second");
    expect(listText).toContain("0/2 completed");

    const got = applyOk(snapshot, { action: "get", id: 2 });
    const gotText = formatTodoResultText(got.params, got.snapshot);
    expect(gotText).toContain("#2");
    expect(gotText).toContain("Second");
    expect(gotText).not.toContain("#1");

    const updated = applyOk(snapshot, {
      action: "update",
      id: 1,
      status: "in_progress",
      priority: "high",
    });
    const updatedText = formatTodoResultText(updated.params, updated.snapshot);
    expect(updatedText).toContain("Updated task #1");
    expect(updatedText).toContain("in_progress");
    expect(updatedText).toContain("high");
    expect(updatedText).toContain("0/2 completed");

    const completed = applyOk(updated.snapshot, {
      action: "update",
      id: 1,
      status: "completed",
    });
    const completedText = formatTodoResultText(completed.params, completed.snapshot);
    expect(completedText).toContain("1/2 completed");

    const deleted = applyOk(completed.snapshot, { action: "delete", id: 2 });
    const deletedText = formatTodoResultText(deleted.params, deleted.snapshot);
    expect(deletedText).toContain("Deleted task #2");
    expect(deletedText).toContain("1/1 completed");

    const cleared = applyOk(deleted.snapshot, { action: "clear" });
    const clearedText = formatTodoResultText(cleared.params, cleared.snapshot);
    expect(clearedText).toContain("Cleared all tasks.");
    expect(clearedText).toContain("0/0 completed");
    expect(clearedText).not.toMatch(ANSI_RE);
  });
});

describe("full /todos list formatting and pagination", () => {
  it("renders ID, title, status, priority, activeForm, header, and empty hint", () => {
    const lines = formatTodoListLines(deepFreeze(fixture));
    expect(lines[0]).toContain("1/5");
    expect(lines).toHaveLength(6);
    expect(lines[1]).toContain("#1");
    expect(lines[1]).toContain("Alpha");
    expect(lines[1]).toContain("completed");
    expect(lines[1]).toContain("high");
    expect(lines[1]).toContain("Doing Alpha");
    expect(lines[3]).toContain("#3");
    expect(lines[3]).toContain("in_progress");
    expect(lines[3]).toContain("low");
    expect(lines.every((line) => !ANSI_RE.test(line))).toBe(true);
    expect(formatTodoListText(fixture)).toBe(lines.join("\n"));

    const empty = createEmptyTodoSnapshot();
    expect(formatTodoListLines(empty)).toEqual([
      "Todo list is empty (0/0 completed).",
    ]);
    expect(formatTodoListText(empty)).toBe(
      "Todo list is empty (0/0 completed).",
    );
  });

  it("paginates long tables without mutating input", () => {
    const lines = deepFreeze([
      "l0",
      "l1",
      "l2",
      "l3",
      "l4",
      "l5",
      "l6",
      "l7",
      "l8",
      "l9",
    ]);
    const first = paginateTodoLines(lines, 0, 4);
    expect(first).toEqual({
      lines: ["l0", "l1", "l2", "l3"],
      page: 0,
      pageCount: 3,
      total: 10,
      start: 0,
      end: 4,
      hasPrevious: false,
      hasNext: true,
    });
    const last = paginateTodoLines(lines, 2, 4);
    expect(last.lines).toEqual(["l8", "l9"]);
    expect(last.start).toBe(8);
    expect(last.end).toBe(10);
    expect(last.hasPrevious).toBe(true);
    expect(last.hasNext).toBe(false);
    expect(last.page).toBe(2);

    expect(paginateTodoLines(lines, 99, 4).page).toBe(2);
    expect(paginateTodoLines(lines, -5, 4).page).toBe(0);
    expect(paginateTodoLines(lines, 0, 0)).toMatchObject({
      pageCount: 10,
      lines: ["l0"],
    });
    expect(paginateTodoLines(lines, 0, Number.NaN)).toMatchObject({
      pageCount: 10,
      lines: ["l0"],
    });
    const empty = paginateTodoLines([], 5, 3);
    expect(empty).toEqual({
      lines: [],
      page: 0,
      pageCount: 1,
      total: 0,
      start: 0,
      end: 0,
      hasPrevious: false,
      hasNext: false,
    });
  });
});

describe("progress summary and plain-text progress lines", () => {
  it("counts done/total and orders incomplete tasks with in_progress first", () => {
    const summary = summarizeTodoProgress(deepFreeze(fixture));
    expect(summary).toMatchObject({
      total: 5,
      completed: 1,
      pending: 3,
      inProgress: 1,
      isEmpty: false,
      allCompleted: false,
      hasIncomplete: true,
      hiddenCount: 1,
    });
    expect(summary.incomplete.map((t) => t.id)).toEqual([3, 2, 4, 5]);
    expect(summary.visible.map((t) => t.id)).toEqual([3, 2, 4]);
    expect(summary.visible[0]).toEqual(fixture.tasks[2]);
    expect(summary.visible[0]).not.toBe(fixture.tasks[2]);

    const one = summarizeTodoProgress(fixture, 1);
    expect(one.visible.map((t) => t.id)).toEqual([3]);
    expect(one.hiddenCount).toBe(3);

    const none = summarizeTodoProgress(fixture, 0);
    expect(none.visible).toEqual([]);
    expect(none.hiddenCount).toBe(4);

    const allDone = summarizeTodoProgress({
      tasks: [{ id: 1, subject: "Done", status: "completed", priority: "low" }],
      nextId: 2,
    });
    expect(allDone.allCompleted).toBe(true);
    expect(allDone.hasIncomplete).toBe(false);
    expect(allDone.incomplete).toEqual([]);

    const empty = summarizeTodoProgress(createEmptyTodoSnapshot());
    expect(empty.isEmpty).toBe(true);
    expect(empty.allCompleted).toBe(false);
    expect(empty.hasIncomplete).toBe(false);

    // Outputs are copies; mutating them cannot touch the frozen snapshot.
    const mutable: TodoTask = { ...summary.incomplete[0] };
    (mutable as { subject: string }).subject = "Changed";
    expect(fixture.tasks[2].subject).toBe("Gamma");
    expect(() => summarizeTodoProgress({ tasks: [], nextId: 0 })).toThrow(TodoError);
  });

  it("formats ANSI-free progress lines, hides extras, and withdraws when done/empty", () => {
    const lines = formatTodoProgressLines(deepFreeze(fixture));
    expect(lines).toBeDefined();
    if (!lines) return;
    expect(lines[0]).toBe("Todos: 1/5 completed");
    expect(lines.every((line) => !ANSI_RE.test(line))).toBe(true);
    expect(lines.join("\n")).toContain("#3 [in_progress] Gamma (active: Doing Gamma)");
    expect(lines.join("\n")).toContain("#2 [pending] Beta");
    expect(lines.join("\n")).toContain("#4 [pending] Delta");
    expect(lines.join("\n")).not.toContain("#5");
    expect(lines.join("\n")).not.toContain("#1");
    expect(lines[lines.length - 1]).toBe("  ... 1 more");

    const one = formatTodoProgressLines(fixture, { maxVisible: 1 });
    expect(one).toEqual([
      "Todos: 1/5 completed",
      "  #3 [in_progress] Gamma (active: Doing Gamma)",
      "  ... 3 more",
    ]);

    expect(
      formatTodoProgressLines({
        tasks: [{ id: 1, subject: "Done", status: "completed", priority: "low" }],
        nextId: 2,
      }),
    ).toBeUndefined();
    expect(formatTodoProgressLines(createEmptyTodoSnapshot())).toBeUndefined();
    expect(formatTodoProgressLines(null)).toBeUndefined();
    expect(formatTodoProgressLines(undefined)).toBeUndefined();
    expect(
      formatTodoProgressLines({ tasks: [], nextId: 0 } as unknown as TodoSnapshot),
    ).toBeUndefined();
  });

  it("truncates narrow widths by display columns including Chinese text", () => {
    const snapshot: TodoSnapshot = {
      tasks: [
        {
          id: 1,
          subject: "检查中文标题在窄终端中的渲染是否会溢出",
          status: "pending",
          priority: "medium",
        },
        {
          id: 2,
          subject: "第二项中文待办也会被截断",
          status: "pending",
          priority: "low",
        },
      ],
      nextId: 3,
    };
    const width = 16;
    const lines = formatTodoProgressLines(deepFreeze(snapshot), {
      maxVisible: 1,
      maxWidth: width,
    });
    expect(lines).toBeDefined();
    if (!lines) return;
    for (const line of lines) {
      expect(testDisplayWidth(line)).toBeLessThanOrEqual(width);
      expect(line).not.toMatch(ANSI_RE);
    }
    expect(lines.some((line) => line.endsWith("…"))).toBe(true);
    expect(lines.join("\n")).not.toContain("检查中文标题在窄终端中的渲染是否会溢出");
    // Hidden count line is also truncated to the column budget.
    expect(testDisplayWidth(lines[lines.length - 1])).toBeLessThanOrEqual(width);
  });
});

describe("Paseo rpiv-todo compatibility mapping", () => {
  const rpivDetails = {
    source: "pi-forge",
    version: 1,
    action: "update",
    params: { action: "update", id: 1, status: "in_progress" },
    nextId: 3,
    tasks: [
      {
        id: 1,
        subject: "复核会话分支",
        status: "in_progress",
        priority: "high",
        activeForm: "正在复核",
      },
      { id: 2, subject: "补测试", status: "completed", priority: "low" },
    ],
    todos: [{ id: 1, content: "tampered", status: "pending", priority: "medium" }],
  };

  it("maps tasks to string-id items and ignores source/version/priority/todos", () => {
    expect(toRpivTodoEvent(rpivDetails)).toEqual({
      action: "update",
      items: [
        {
          id: "1",
          text: "复核会话分支",
          status: "in_progress",
          completed: false,
          activeForm: "正在复核",
        },
        { id: "2", text: "补测试", status: "completed", completed: true },
      ],
    });

    // Extra/omitted fields do not change the mapping.
    const minimal = {
      action: "get",
      params: { action: "get", id: 2 },
      tasks: [
        { id: 1, subject: "A", status: "pending", priority: "urgent-extra" },
        { id: 2, subject: "B", status: "completed", priority: "low" },
      ],
    };
    expect(toRpivTodoEvent(minimal)).toEqual({
      action: "get",
      items: [
        { id: "1", text: "A", status: "pending", completed: false },
        { id: "2", text: "B", status: "completed", completed: true },
      ],
    });
  });

  it("handles clearing, deleted rows, and rejection inputs", () => {
    expect(
      toRpivTodoEvent({
        action: "clear",
        params: { action: "clear" },
        tasks: [],
      }),
    ).toEqual({ action: "clear", items: [] });

    expect(
      toRpivTodoEvent({
        action: "delete",
        params: { action: "delete", id: 1 },
        tasks: [
          { id: 1, subject: "gone", status: "pending", priority: "medium", deleted: true },
          { id: 2, subject: "kept", status: "pending", priority: "medium" },
        ],
      }),
    ).toEqual({
      action: "delete",
      items: [{ id: "2", text: "kept", status: "pending", completed: false }],
    });

    // Failure and malformed payloads must not look like a todo event.
    expect(toRpivTodoEvent({ ...rpivDetails, error: "boom" })).toBeNull();
    expect(toRpivTodoEvent({ ...rpivDetails, params: undefined })).toBeNull();
    expect(
      toRpivTodoEvent({ ...rpivDetails, params: { action: "create" } }),
    ).toBeNull();
    expect(toRpivTodoEvent({ ...rpivDetails, action: undefined })).toBeNull();
    expect(
      toRpivTodoEvent({ ...rpivDetails, action: "toggle", params: { action: "toggle" } }),
    ).toBeNull();
    expect(
      toRpivTodoEvent({
        action: "list",
        params: { action: "list" },
        todos: [{ id: 1, content: "A", status: "pending", priority: "medium" }],
      }),
    ).toBeNull();
    expect(
      toRpivTodoEvent({
        action: "list",
        params: { action: "list" },
        phases: [{ name: "p", tasks: [] }],
      }),
    ).toBeNull();
    expect(toRpivTodoEvent("details")).toBeNull();
    expect(toRpivTodoEvent(null)).toBeNull();
    expect(
      toRpivTodoEvent({
        action: "list",
        params: { action: "list" },
        tasks: ["[truncated]"],
      }),
    ).toBeNull();
    expect(
      toRpivTodoEvent({
        action: "list",
        params: { action: "list" },
        tasks: [{ id: "1", subject: "A", status: "pending", priority: "medium" }],
      }),
    ).toBeNull();
    expect(
      toRpivTodoEvent({
        action: "list",
        params: { action: "list" },
        tasks: [{ id: 1, subject: "A", status: "running", priority: "medium" }],
      }),
    ).toBeNull();
    expect(
      toRpivTodoEvent({
        action: "list",
        params: { action: "list" },
        tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium", activeForm: 7 }],
      }),
    ).toBeNull();
  });

  it("maps realtime and history tool results identically and rejects running/failed", () => {
    const realtime = {
      type: "tool_execution_end",
      toolName: "todo",
      status: "completed",
      isError: false,
      result: { details: rpivDetails },
    };
    const history = {
      role: "toolResult",
      toolName: "todo",
      isError: false,
      details: rpivDetails,
    };
    const expected = toRpivTodoEvent(rpivDetails);
    expect(mapPiTodoToolResult(realtime)).toEqual(expected);
    expect(mapPiTodoToolResult(history)).toEqual(expected);
    expect(mapPiTodoToolResult(realtime)).toEqual(mapPiTodoToolResult(history));

    expect(
      mapPiTodoToolResult({
        ...realtime,
        status: "running",
        isError: false,
      }),
    ).toBeNull();
    expect(
      mapPiTodoToolResult({ ...realtime, status: "failed", isError: true }),
    ).toBeNull();
    expect(mapPiTodoToolResult({ ...history, isError: true })).toBeNull();
    expect(
      mapPiTodoToolResult({
        ...history,
        details: { ...rpivDetails, error: "tool failed" },
      }),
    ).toBeNull();
    expect(
      mapPiTodoToolResult({ ...history, toolName: "todowrite" }),
    ).toBeNull();
    expect(
      mapPiTodoToolResult({ ...history, toolName: "TodoWrite" }),
    ).toBeNull();
    expect(mapPiTodoToolResult({ ...history, details: "text" })).toBeNull();
    expect(mapPiTodoToolResult({ ...history, details: undefined })).toBeNull();
    expect(mapPiTodoToolResult({ ...history, role: "assistant" })).toBeNull();
    expect(mapPiTodoToolResult(null)).toBeNull();
  });

  it("keeps the real action and full list on single-item queries", () => {
    const details = encodeTodoDetails(
      { action: "get", id: 2 },
      {
        tasks: [
          { id: 1, subject: "A", status: "in_progress", priority: "high" },
          { id: 2, subject: "B", status: "pending", priority: "medium" },
        ],
        nextId: 3,
      },
    );
    expect(details.action).toBe("get");
    expect(details.params).toEqual({ action: "get", id: 2 });
    expect(toRpivTodoEvent(details)).toEqual({
      action: "get",
      items: [
        { id: "1", text: "A", status: "in_progress", completed: false },
        { id: "2", text: "B", status: "pending", completed: false },
      ],
    });
  });
});

describe("Pi App / Percho todos view (read-only)", () => {
  it("reads encoded details and preserves order, tri-state, and priority", () => {
    const details = encodeTodoDetails({ action: "get", id: 2 }, deepFreeze(fixture));
    const view = readExternalTodosView(details);
    expect(view).toEqual([
      { id: 1, content: "Alpha", status: "completed", priority: "high" },
      { id: 2, content: "Beta", status: "pending", priority: "medium" },
      { id: 3, content: "Gamma", status: "in_progress", priority: "low" },
      { id: 4, content: "Delta", status: "pending", priority: "high" },
      { id: 5, content: "Epsilon", status: "pending", priority: "low" },
    ]);

    const cleared = encodeTodoDetails(
      { action: "clear" },
      createEmptyTodoSnapshot(),
    );
    expect(readExternalTodosView(cleared)).toEqual([]);
  });

  it("supports content/status fallbacks, filters unreadable rows, and rejects bad input", () => {
    const input = deepFreeze({
      todos: [
        { id: 1, text: "from text", status: "in_progress" },
        { id: 2, content: "from content", done: false, priority: "high" },
        { id: 3, subject: "from subject", status: "completed", activeForm: "Doing" },
        { id: 4, title: "from title", done: true },
        { id: "5", content: "string id", done: false, priority: "urgent" },
        { content: "no id", status: "pending" },
        { id: 6, status: "pending" },
        { id: 7, content: "   ", status: "pending" },
        { id: 8, content: "bad status", status: "cancelled" },
        "not a row",
      ],
    });
    const before = JSON.stringify(input);
    const view = readExternalTodosView(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(view).toEqual([
      { id: 1, content: "from text", status: "in_progress" },
      { id: 2, content: "from content", status: "pending", priority: "high" },
      { id: 3, content: "from subject", status: "completed", activeForm: "Doing" },
      { id: 4, content: "from title", status: "completed" },
      { id: 5, content: "string id", status: "pending" },
    ]);

    const bare = [{ id: 1, content: "A", status: "pending" }];
    expect(readExternalTodosView(bare)).toEqual([
      { id: 1, content: "A", status: "pending" },
    ]);
    expect(readExternalTodosView({ todos: [] })).toEqual([]);
    expect(readExternalTodosView({})).toBeNull();
    expect(readExternalTodosView({ todos: "not-array" })).toBeNull();
    expect(readExternalTodosView("text")).toBeNull();
    expect(readExternalTodosView(null)).toBeNull();
  });

  it("cannot be used as a recovery or write source", () => {
    const onlyTodos = {
      source: "pi-forge",
      version: 1,
      action: "list",
      params: { action: "list" },
      nextId: 2,
      todos: [{ id: 1, content: "A", status: "pending", priority: "medium" }],
    };
    expect(decodeTodoDetails(onlyTodos).ok).toBe(false);
    const recovered = recoverTodoFromBranch([
      { type: "message", message: { role: "toolResult", toolName: "todo", isError: false, details: onlyTodos } },
    ]);
    expect(recovered.status).toBe("ok");
    if (recovered.status === "ok") {
      expect(recovered.snapshot).toEqual({ tasks: [], nextId: 1 });
    }

    // No projection function writes to or shares mutable state with its input.
    const snapshot = deepFreeze(fixture);
    const view = readExternalTodosView(encodeTodoDetails({ action: "list" }, snapshot));
    expect(view).not.toBeNull();
    if (view) {
      view[0].content = "Mutated view";
      expect(snapshot.tasks[0].subject).toBe("Alpha");
    }
  });
});

describe("projection stability and core isolation", () => {
  it("repeats identically on a deep-frozen snapshot with no side effects", () => {
    const frozen = deepFreeze(fixture);
    const before = JSON.stringify(frozen);
    const params: TodoActionParams = { action: "update", id: 3, status: "in_progress" };

    const details1 = encodeTodoDetails(params, frozen);
    const details2 = encodeTodoDetails(params, frozen);
    expect(details2).toEqual(details1);
    expect(details2).not.toBe(details1);
    expect(details2.tasks).not.toBe(details1.tasks);
    expect(details2.todos).not.toBe(details1.todos);

    const text1 = formatTodoResultText(params, frozen);
    const text2 = formatTodoResultText(params, frozen);
    expect(text2).toBe(text1);

    const list1 = formatTodoListLines(frozen);
    const list2 = formatTodoListLines(frozen);
    expect(list2).toEqual(list1);
    expect(list2).not.toBe(list1);

    const summary1 = summarizeTodoProgress(frozen);
    const summary2 = summarizeTodoProgress(frozen);
    expect(summary2).toEqual(summary1);

    const progress1 = formatTodoProgressLines(frozen);
    const progress2 = formatTodoProgressLines(frozen);
    expect(progress2).toEqual(progress1);

    const rpiv1 = toRpivTodoEvent(details1);
    const rpiv2 = toRpivTodoEvent(details1);
    expect(rpiv2).toEqual(rpiv1);

    const view1 = readExternalTodosView(details1);
    const view2 = readExternalTodosView(details1);
    expect(view2).toEqual(view1);

    expect(JSON.stringify(frozen)).toBe(before);
    expect(snapshotJsonEquals(frozen, fixture)).toBe(true);

    // Mutating a derived output does not leak into the snapshot or later runs.
    (details1.tasks[0] as { subject: string }).subject = "Changed";
    (details1.todos[0] as { content: string }).content = "Changed";
    (list1 as string[])[0] = "Changed";
    expect(encodeTodoDetails(params, frozen)).toEqual(details2);
    expect(formatTodoListLines(frozen)).toEqual(list2);
  });

  it("keeps tool/history results identical with no consumer, an added view, or a rejecting consumer", () => {
    const modes = ["none", "enabled", "rejected"] as const;

    const runScenario = (mode: (typeof modes)[number]) => {
      let snapshot = createEmptyTodoSnapshot();
      const branch: Record<string, unknown>[] = [];
      const trace: Record<string, unknown>[] = [];

      const useProjections = (actionParams: TodoActionParams, snap: TodoSnapshot) => {
        const generate = () => {
          encodeTodoDetails(actionParams, snap);
          formatTodoResultText(actionParams, snap);
          formatTodoListLines(snap);
          formatTodoListText(snap);
          summarizeTodoProgress(snap);
          formatTodoProgressLines(snap);
          // Test-only consumer projection: exists only in this test file.
          testOnlyTodoView(snap);
        };
        generate();
        generate(); // repeated generation must not change anything
        if (mode === "rejected") {
          try {
            throw new Error("simulated consumer rejection");
          } catch {
            // A rejecting view does not affect core state or history.
          }
        }
      };

      const apply = (params: unknown) => {
        const result = applyTodoAction(snapshot, params);
        const entry: Record<string, unknown> = {
          ok: result.ok,
          action: (params as { action?: string }).action,
          code: result.ok ? undefined : result.error.code,
        };
        if (result.ok) {
          snapshot = result.snapshot;
          const details = encodeTodoDetails(result.params, result.snapshot);
          if (mode !== "none") {
            useProjections(result.params, result.snapshot);
          }
          branch.push({
            type: "message",
            message: {
              role: "toolResult",
              toolName: "todo",
              isError: false,
              details,
            },
          });
          entry.ids = snapshot.tasks.map((t) => t.id);
          entry.statuses = snapshot.tasks.map((t) => t.status);
          entry.nextId = snapshot.nextId;
        }
        trace.push(entry);
        return result;
      };

      apply({ action: "create", subject: "A" });
      const forkPointBranch = branch.slice();
      apply({ action: "create", subject: "B" });
      apply({ action: "update", id: 1, status: "in_progress" });
      apply({ action: "update", id: 2, status: "in_progress" }); // conflict
      apply({ action: "update", id: 1, status: "completed" });
      apply({ action: "update", id: 2, status: "in_progress" });
      apply({ action: "update", id: 2, status: "completed" });
      const beforeClearBranch = branch.slice();
      apply({ action: "clear" });
      apply({ action: "create", subject: "C" });

      const currentBranch = branch.slice();
      const recoveredFork = recoverTodoFromBranch(forkPointBranch);
      let forkClearCreate: TodoSnapshot | null = null;
      if (recoveredFork.status === "ok") {
        const cleared = applyTodoAction(recoveredFork.snapshot, { action: "clear" });
        if (cleared.ok) {
          const created = applyTodoAction(cleared.snapshot, {
            action: "create",
            subject: "C",
          });
          if (created.ok) forkClearCreate = created.snapshot;
        }
      }
      const recoveredForkAfter = recoverTodoFromBranch(forkPointBranch);
      const recoveredBeforeClear = recoverTodoFromBranch(beforeClearBranch);
      const recoveredCurrent = recoverTodoFromBranch(currentBranch);

      return {
        trace,
        branchLength: branch.length,
        currentSnapshot: snapshot,
        forkRecovered: recoveredFork.status === "ok" ? recoveredFork.snapshot : null,
        forkClearCreate,
        forkRecoveredAgain:
          recoveredForkAfter.status === "ok" ? recoveredForkAfter.snapshot : null,
        beforeClearRecovered:
          recoveredBeforeClear.status === "ok"
            ? recoveredBeforeClear.snapshot
            : null,
        currentRecovered:
          recoveredCurrent.status === "ok" ? recoveredCurrent.snapshot : null,
      };
    };

    const baseline = runScenario("none");
    const enabled = runScenario("enabled");
    const rejected = runScenario("rejected");

    expect(enabled).toEqual(baseline);
    expect(rejected).toEqual(baseline);

    // Verify the scripted semantics are actually what happened.
    expect(baseline.branchLength).toBe(8); // failed conflict did not append
    expect(baseline.trace.map((t) => t.ok)).toEqual([
      true,
      true,
      true,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(baseline.trace[3].code).toBe("in_progress_conflict");
    expect(baseline.trace[3].ids).toBeUndefined();
    expect(baseline.forkRecovered).toEqual({
      tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium" }],
      nextId: 2,
    });
    expect(baseline.forkClearCreate).toEqual({
      tasks: [{ id: 2, subject: "C", status: "pending", priority: "medium" }],
      nextId: 3,
    });
    expect(baseline.forkRecoveredAgain).toEqual(baseline.forkRecovered);
    expect(baseline.beforeClearRecovered).toEqual({
      tasks: [
        { id: 1, subject: "A", status: "completed", priority: "medium" },
        { id: 2, subject: "B", status: "completed", priority: "medium" },
      ],
      nextId: 3,
    });
    expect(baseline.currentSnapshot).toEqual({
      tasks: [{ id: 3, subject: "C", status: "pending", priority: "medium" }],
      nextId: 4,
    });
    expect(baseline.currentRecovered).toEqual(baseline.currentSnapshot);
  });
});

function snapshotJsonEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
