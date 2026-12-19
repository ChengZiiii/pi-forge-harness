import { describe, expect, it } from "vitest";
import {
  applyTodoAction,
  createEmptyTodoSnapshot,
  isTodoAction,
  isTodoPriority,
  isTodoStatus,
  normalizeTodoActionParams,
  TODO_MAX_TASKS,
  TodoError,
  validateTodoSnapshot,
  type TodoActionResult,
  type TodoErrorCode,
  type TodoSnapshot,
} from "../src/todo/state.js";

function expectFailure(
  result: TodoActionResult,
  code: TodoErrorCode,
): TodoError {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected failure");
  expect(result.error).toBeInstanceOf(TodoError);
  expect(result.error.code).toBe(code);
  return result.error;
}

function expectSuccess(result: TodoActionResult) {
  expect(result.ok).toBe(true);
  if (!result.ok) throw result.error;
  return result;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe("todo state: basics and defaults", () => {
  it("starts with an immutable empty snapshot and nextId 1", () => {
    const empty = createEmptyTodoSnapshot();
    expect(empty).toEqual({ tasks: [], nextId: 1 });
    expect(Object.isFrozen(empty)).toBe(true);
    expect(Object.isFrozen(empty.tasks)).toBe(true);
    expect(createEmptyTodoSnapshot()).not.toBe(empty);
  });

  it("creates with defaults and trims text", () => {
    const result = expectSuccess(
      applyTodoAction(createEmptyTodoSnapshot(), {
        action: "create",
        subject: "  First task  ",
      }),
    );
    expect(result.action).toBe("create");
    expect(result.params).toEqual({
      action: "create",
      subject: "First task",
      status: "pending",
      priority: "medium",
    });
    expect(result.snapshot).toEqual({
      tasks: [
        {
          id: 1,
          subject: "First task",
          status: "pending",
          priority: "medium",
        },
      ],
      nextId: 2,
    });
    expect(result.task).toEqual(result.snapshot.tasks[0]);
  });

  it("creates explicit status/priority/activeForm and keeps same-name tasks distinct", () => {
    let snapshot = createEmptyTodoSnapshot();
    const first = expectSuccess(
      applyTodoAction(snapshot, {
        action: "create",
        subject: "Same name",
        status: "in_progress",
        priority: "high",
        activeForm: "  Doing the thing  ",
      }),
    );
    snapshot = first.snapshot;
    expect(first.snapshot.tasks).toEqual([
      {
        id: 1,
        subject: "Same name",
        status: "in_progress",
        priority: "high",
        activeForm: "Doing the thing",
      },
    ]);

    const second = expectSuccess(
      applyTodoAction(snapshot, { action: "create", subject: "Same name" }),
    );
    expect(second.snapshot.tasks.map((t) => t.id)).toEqual([1, 2]);
    expect(second.snapshot.tasks[0].subject).toBe("Same name");
    expect(second.snapshot.tasks[1].subject).toBe("Same name");
    expect(second.snapshot.nextId).toBe(3);
  });

  it("list/get are read-only and return fresh immutable snapshots", () => {
    const created = expectSuccess(
      applyTodoAction(createEmptyTodoSnapshot(), {
        action: "create",
        subject: "Alpha",
      }),
    );
    const before = created.snapshot;

    const listed = expectSuccess(applyTodoAction(before, { action: "list" }));
    expect(listed.action).toBe("list");
    expect(listed.params).toEqual({ action: "list" });
    expect(listed.snapshot).toEqual(before);
    expect(listed.snapshot).not.toBe(before);
    expect(listed.snapshot.tasks).not.toBe(before.tasks);
    expect(listed.snapshot.tasks[0]).not.toBe(before.tasks[0]);
    expect(listed.task).toBeUndefined();

    const got = expectSuccess(
      applyTodoAction(before, { action: "get", id: 1 }),
    );
    expect(got.params).toEqual({ action: "get", id: 1 });
    expect(got.task).toEqual(before.tasks[0]);
    expect(got.task).not.toBe(before.tasks[0]);
    expect(got.snapshot).toEqual(before);
    expect(got.snapshot.nextId).toBe(2);

    expect(expectFailure(applyTodoAction(before, { action: "get", id: 2 }), "not_found").message).toContain("2");
  });
});

describe("todo state: update/delete/clear and id lifecycle", () => {
  it("updates only specified fields, keeps order, and reopens completed tasks", () => {
    let snapshot = createEmptyTodoSnapshot();
    for (const subject of ["A", "B", "C"]) {
      snapshot = expectSuccess(
        applyTodoAction(snapshot, { action: "create", subject }),
      ).snapshot;
    }
    const before = snapshot;

    const updated = expectSuccess(
      applyTodoAction(snapshot, {
        action: "update",
        id: 2,
        subject: "  B renamed ",
        priority: "high",
        status: "in_progress",
        activeForm: "Working on B",
      }),
    );
    snapshot = updated.snapshot;
    expect(snapshot.tasks.map((t) => t.id)).toEqual([1, 2, 3]);
    expect(snapshot.tasks[1]).toEqual({
      id: 2,
      subject: "B renamed",
      status: "in_progress",
      priority: "high",
      activeForm: "Working on B",
    });
    expect(snapshot.tasks[0]).toEqual(before.tasks[0]);
    expect(snapshot.tasks[2]).toEqual(before.tasks[2]);
    expect(snapshot.nextId).toBe(4);
    expect(updated.task).toEqual(snapshot.tasks[1]);
    expect(updated.params).toEqual({
      action: "update",
      id: 2,
      subject: "B renamed",
      priority: "high",
      status: "in_progress",
      activeForm: "Working on B",
    });

    const completed = expectSuccess(
      applyTodoAction(snapshot, {
        action: "update",
        id: 2,
        status: "completed",
      }),
    );
    snapshot = completed.snapshot;
    expect(snapshot.tasks[1].status).toBe("completed");
    expect(snapshot.tasks[1].activeForm).toBe("Working on B");

    const reopened = expectSuccess(
      applyTodoAction(snapshot, {
        action: "update",
        id: 2,
        status: "pending",
      }),
    );
    expect(reopened.snapshot.tasks[1].status).toBe("pending");
  });

  it("allows switching in_progress only after clearing the previous one", () => {
    let snapshot = createEmptyTodoSnapshot();
    snapshot = expectSuccess(
      applyTodoAction(snapshot, {
        action: "create",
        subject: "A",
        status: "in_progress",
      }),
    ).snapshot;
    snapshot = expectSuccess(
      applyTodoAction(snapshot, { action: "create", subject: "B" }),
    ).snapshot;

    const conflict = expectFailure(
      applyTodoAction(snapshot, {
        action: "update",
        id: 2,
        status: "in_progress",
      }),
      "in_progress_conflict",
    );
    expect(conflict.message).toContain("1");
    expect(conflict.details?.existingId).toBe(1);
    expect(expectFailure(
      applyTodoAction(snapshot, {
        action: "create",
        subject: "C",
        status: "in_progress",
      }),
      "in_progress_conflict",
    ).message).toContain("1");

    // Failed attempts leave both tasks and nextId untouched.
    expect(snapshot.tasks.map((t) => [t.id, t.status])).toEqual([
      [1, "in_progress"],
      [2, "pending"],
    ]);
    expect(snapshot.nextId).toBe(3);

    const aDone = expectSuccess(
      applyTodoAction(snapshot, {
        action: "update",
        id: 1,
        status: "completed",
      }),
    );
    const bStarted = expectSuccess(
      applyTodoAction(aDone.snapshot, {
        action: "update",
        id: 2,
        status: "in_progress",
      }),
    );
    expect(bStarted.snapshot.tasks.map((t) => t.status)).toEqual([
      "completed",
      "in_progress",
    ]);
  });

  it("delete removes only the target and never recycles ids", () => {
    let snapshot = createEmptyTodoSnapshot();
    for (const subject of ["A", "B", "C"]) {
      snapshot = expectSuccess(
        applyTodoAction(snapshot, { action: "create", subject }),
      ).snapshot;
    }
    const deleted = expectSuccess(
      applyTodoAction(snapshot, { action: "delete", id: 2 }),
    );
    expect(deleted.snapshot.tasks.map((t) => t.id)).toEqual([1, 3]);
    expect(deleted.snapshot.nextId).toBe(4);
    expect(deleted.task?.id).toBe(2);
    expect(deleted.params).toEqual({ action: "delete", id: 2 });

    const recreated = expectSuccess(
      applyTodoAction(deleted.snapshot, { action: "create", subject: "D" }),
    );
    expect(recreated.snapshot.tasks.map((t) => t.id)).toEqual([1, 3, 4]);
    expect(recreated.snapshot.nextId).toBe(5);

    expect(
      expectFailure(
        applyTodoAction(deleted.snapshot, { action: "delete", id: 2 }),
        "not_found",
      ).message,
    ).toContain("2");
  });

  it("clear empties the list without resetting nextId, including repeated clears", () => {
    let snapshot = createEmptyTodoSnapshot();
    snapshot = expectSuccess(
      applyTodoAction(snapshot, { action: "create", subject: "A" }),
    ).snapshot;
    snapshot = expectSuccess(
      applyTodoAction(snapshot, { action: "create", subject: "B" }),
    ).snapshot;

    const cleared = expectSuccess(applyTodoAction(snapshot, { action: "clear" }));
    expect(cleared.snapshot).toEqual({ tasks: [], nextId: 3 });
    expect(cleared.params).toEqual({ action: "clear" });
    expect(cleared.task).toBeUndefined();

    const clearedAgain = expectSuccess(
      applyTodoAction(cleared.snapshot, { action: "clear" }),
    );
    expect(clearedAgain.snapshot).toEqual({ tasks: [], nextId: 3 });

    const next = expectSuccess(
      applyTodoAction(clearedAgain.snapshot, {
        action: "create",
        subject: "C",
      }),
    );
    expect(next.snapshot.tasks[0].id).toBe(3);
    expect(next.snapshot.nextId).toBe(4);

    // Fork point: one task, nextId 2; clearing on the sibling still starts at 2.
    const forkPoint = expectSuccess(
      applyTodoAction(createEmptyTodoSnapshot(), {
        action: "create",
        subject: "A",
      }),
    ).snapshot;
    const siblingClear = expectSuccess(
      applyTodoAction(forkPoint, { action: "clear" }),
    ).snapshot;
    const siblingCreate = expectSuccess(
      applyTodoAction(siblingClear, { action: "create", subject: "C" }),
    ).snapshot;
    expect(siblingCreate.tasks[0].id).toBe(2);
  });

  it("does not share mutable references with caller input and freezes outputs", () => {
    const mutableInput: TodoSnapshot = {
      tasks: [
        {
          id: 1,
          subject: "Original",
          status: "pending",
          priority: "medium",
        },
      ],
      nextId: 2,
    };
    const listed = expectSuccess(
      applyTodoAction(mutableInput, { action: "list" }),
    );
    expect(listed.snapshot).not.toBe(mutableInput);
    expect(listed.snapshot.tasks).not.toBe(mutableInput.tasks);
    expect(listed.snapshot.tasks[0]).not.toBe(mutableInput.tasks[0]);
    expect(Object.isFrozen(listed.snapshot)).toBe(true);
    expect(Object.isFrozen(listed.snapshot.tasks)).toBe(true);
    expect(Object.isFrozen(listed.snapshot.tasks[0])).toBe(true);

    const updated = expectSuccess(
      applyTodoAction(mutableInput, {
        action: "update",
        id: 1,
        subject: "Changed",
      }),
    );
    expect(mutableInput.tasks[0].subject).toBe("Original");
    expect(updated.snapshot.tasks[0].subject).toBe("Changed");

    // Frozen input also works and old snapshot is untouched.
    const frozen = deepFreeze(updated.snapshot);
    const beforeJson = JSON.stringify(frozen);
    const after = expectSuccess(
      applyTodoAction(frozen, { action: "create", subject: "Another" }),
    );
    expect(JSON.stringify(frozen)).toBe(beforeJson);
    expect(frozen.tasks).toHaveLength(1);
    expect(after.snapshot.tasks).toHaveLength(2);
  });
});

describe("todo state: rejection cases", () => {
  const empty = createEmptyTodoSnapshot();

  it("rejects unknown actions, non-object params, and extra keys", () => {
    expectFailure(applyTodoAction(empty, null), "invalid_params");
    expectFailure(applyTodoAction(empty, []), "invalid_params");
    expectFailure(applyTodoAction(empty, "create"), "invalid_params");
    expectFailure(applyTodoAction(empty, {}), "unknown_action");
    expectFailure(applyTodoAction(empty, { action: "toggle", id: 1 }), "unknown_action");
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "x", id: 9 }),
      "unknown_key",
    );
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "x", source: "pi-forge" }),
      "unknown_key",
    );
    expectFailure(
      applyTodoAction(empty, { action: "list", id: 1 }),
      "unknown_key",
    );
    expectFailure(
      applyTodoAction(empty, { action: "get", id: 1, subject: "x" }),
      "unknown_key",
    );
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "x", bogus: undefined }),
      "unknown_key",
    );
  });

  it("rejects invalid ids", () => {
    const badIds: unknown[] = [
      0,
      -1,
      1.5,
      "1",
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      null,
      undefined,
    ];
    for (const id of badIds) {
      expectFailure(applyTodoAction(empty, { action: "get", id }), "invalid_id");
      expectFailure(applyTodoAction(empty, { action: "delete", id }), "invalid_id");
      expectFailure(
        applyTodoAction(empty, { action: "update", id, subject: "x" }),
        "invalid_id",
      );
    }
  });

  it("rejects invalid enum values and empty updates", () => {
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "x", status: "done" }),
      "invalid_status",
    );
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "x", priority: "urgent" }),
      "invalid_priority",
    );
    const created = expectSuccess(
      applyTodoAction(empty, { action: "create", subject: "A" }),
    ).snapshot;
    expectFailure(
      applyTodoAction(created, { action: "update", id: 1 }),
      "empty_update",
    );
    expectFailure(
      applyTodoAction(created, { action: "update", id: 1, subject: undefined }),
      "empty_update",
    );
    expectFailure(
      applyTodoAction(created, { action: "update", id: 1, status: "running" }),
      "invalid_status",
    );
    expectFailure(
      applyTodoAction(created, { action: "update", id: 1, priority: "urgent" }),
      "invalid_priority",
    );
    expectFailure(
      applyTodoAction(created, { action: "update", id: 99, subject: "x" }),
      "not_found",
    );
    expectFailure(
      applyTodoAction(created, { action: "delete", id: 99 }),
      "not_found",
    );
  });

  it("validates Unicode code point length 1-200 for subject and activeForm", () => {
    const at200 = "😀".repeat(200);
    const at201 = "😀".repeat(201);
    const okResult = expectSuccess(
      applyTodoAction(empty, { action: "create", subject: at200 }),
    );
    expect(Array.from(okResult.snapshot.tasks[0].subject)).toHaveLength(200);

    expectFailure(
      applyTodoAction(empty, { action: "create", subject: at201 }),
      "invalid_subject",
    );
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "中文".repeat(101) }),
      "invalid_subject",
    );
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "" }),
      "invalid_subject",
    );
    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "   \t  " }),
      "invalid_subject",
    );
    const created = okResult.snapshot;
    expectFailure(
      applyTodoAction(created, {
        action: "update",
        id: 1,
        activeForm: "x".repeat(201),
      }),
      "invalid_active_form",
    );
    const okActive = expectSuccess(
      applyTodoAction(created, {
        action: "update",
        id: 1,
        activeForm: "中".repeat(200),
      }),
    );
    expect(Array.from(okActive.snapshot.tasks[0].activeForm ?? "")).toHaveLength(200);
    expectFailure(
      applyTodoAction(created, {
        action: "update",
        id: 1,
        activeForm: "中".repeat(201),
      }),
      "invalid_active_form",
    );
  });

  it("rejects control characters, line breaks, and bidi controls", () => {
    const bad = [
      "a\u0000b",
      "a\u001fb",
      "\u0009tab",
      "line\nbreak",
      "line\rbreak",
      "trailing\n",
      "a\u007fb",
      "a\u0080b",
      "a\u009fb",
      "a\u2028b",
      "a\u2029b",
      "a\u200eb",
      "a\u200fb",
      "a\u061cb",
      "a\u202ab",
      "a\u202eb",
      "a\u2066b",
      "a\u2069b",
    ];
    for (const text of bad) {
      expectFailure(
        applyTodoAction(empty, { action: "create", subject: text }),
        "invalid_subject",
      );
      expectFailure(
        applyTodoAction(empty, {
          action: "create",
          subject: "ok",
          activeForm: text,
        }),
        "invalid_active_form",
      );
    }
    const created = expectSuccess(
      applyTodoAction(empty, { action: "create", subject: "ok" }),
    ).snapshot;
    expectFailure(
      applyTodoAction(created, { action: "update", id: 1, subject: "a\u0000b" }),
      "invalid_subject",
    );
  });

  it("enforces the 100-task capacity and leaves state untouched at the boundary", () => {
    let snapshot = createEmptyTodoSnapshot();
    for (let i = 0; i < TODO_MAX_TASKS; i++) {
      snapshot = expectSuccess(
        applyTodoAction(snapshot, {
          action: "create",
          subject: `Task ${i + 1}`,
        }),
      ).snapshot;
    }
    expect(snapshot.tasks).toHaveLength(100);
    expect(snapshot.nextId).toBe(101);

    const before = JSON.stringify(snapshot);
    expectFailure(
      applyTodoAction(snapshot, { action: "create", subject: "Overflow" }),
      "capacity_exceeded",
    );
    expect(JSON.stringify(snapshot)).toBe(before);

    expect(validateTodoSnapshot(snapshot).ok).toBe(true);
    const tooMany = {
      ...snapshot,
      tasks: [...snapshot.tasks, { id: 101, subject: "x", status: "pending", priority: "medium" }],
    };
    expect(validateTodoSnapshot(tooMany).ok).toBe(false);

    // Updates/deletes still work at capacity.
    const updated = expectSuccess(
      applyTodoAction(snapshot, { action: "update", id: 1, priority: "high" }),
    );
    expect(updated.snapshot.tasks).toHaveLength(100);
  });

  it("rejects nextId overflow without consuming an id", () => {
    const overflowSnapshot: TodoSnapshot = { tasks: [], nextId: Number.MAX_SAFE_INTEGER };
    const validated = validateTodoSnapshot(overflowSnapshot);
    expect(validated.ok).toBe(true);
    const result = applyTodoAction(overflowSnapshot, {
      action: "create",
      subject: "Last",
    });
    expectFailure(result, "next_id_overflow");
    expect(overflowSnapshot.tasks).toHaveLength(0);
    expect(overflowSnapshot.nextId).toBe(Number.MAX_SAFE_INTEGER);

    // Read/update still work with that nextId.
    const listed = expectSuccess(applyTodoAction(overflowSnapshot, { action: "list" }));
    expect(listed.snapshot.nextId).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("rejects pre-aborted signals and leaves state usable", () => {
    const controller = new AbortController();
    controller.abort();
    const before = JSON.stringify(empty);

    expectFailure(
      applyTodoAction(empty, { action: "create", subject: "A" }, { signal: controller.signal }),
      "aborted",
    );
    expectFailure(
      applyTodoAction(empty, { action: "list" }, { signal: controller.signal }),
      "aborted",
    );
    expect(JSON.stringify(empty)).toBe(before);

    const after = expectSuccess(
      applyTodoAction(empty, { action: "create", subject: "A" }),
    );
    expect(after.snapshot.tasks[0].id).toBe(1);
  });

  it("never partially writes on failure and always leaves a usable snapshot", () => {
    const created = expectSuccess(
      applyTodoAction(empty, { action: "create", subject: "Keep" }),
    ).snapshot;
    const before = JSON.stringify(created);

    expectFailure(
      applyTodoAction(created, { action: "update", id: 1, status: "in_progress", priority: "bad" as never }),
      "invalid_priority",
    );
    expectFailure(
      applyTodoAction(created, { action: "delete", id: 1, extra: true }),
      "unknown_key",
    );
    expectFailure(
      applyTodoAction(created, { action: "get", id: 2 }),
      "not_found",
    );
    expect(JSON.stringify(created)).toBe(before);
    expect(created.nextId).toBe(2);

    const next = expectSuccess(
      applyTodoAction(created, { action: "create", subject: "Next" }),
    );
    expect(next.snapshot.tasks.map((t) => t.id)).toEqual([1, 2]);
  });
});

describe("todo state: snapshot validation and helpers", () => {
  it("validates canonical snapshots and rejects corrupt shapes", () => {
    const valid: TodoSnapshot = {
      tasks: [
        { id: 1, subject: "A", status: "in_progress", priority: "high", activeForm: "Doing A" },
        { id: 3, subject: "B", status: "completed", priority: "low" },
      ],
      nextId: 4,
    };
    const result = validateTodoSnapshot(valid);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot).toEqual(valid);
      expect(result.snapshot).not.toBe(valid);
      expect(Object.isFrozen(result.snapshot)).toBe(true);
    }

    const badSnapshots: unknown[] = [
      null,
      [],
      "snapshot",
      { tasks: [], nextId: 0 },
      { tasks: [], nextId: 1.5 },
      { tasks: [], nextId: "1" },
      { tasks: [], nextId: Number.MAX_SAFE_INTEGER + 1 },
      { tasks: "nope", nextId: 1 },
      { tasks: ["[truncated]"], nextId: 1 },
      { tasks: [], nextId: 1, extra: true },
      {
        tasks: [
          { id: 1, subject: "A", status: "pending", priority: "medium" },
          { id: 1, subject: "B", status: "pending", priority: "medium" },
        ],
        nextId: 2,
      },
      {
        tasks: [
          { id: 2, subject: "B", status: "pending", priority: "medium" },
          { id: 1, subject: "A", status: "pending", priority: "medium" },
        ],
        nextId: 3,
      },
      {
        tasks: [{ id: 2, subject: "B", status: "pending", priority: "medium" }],
        nextId: 2,
      },
      {
        tasks: [
          { id: 1, subject: "A", status: "in_progress", priority: "medium" },
          { id: 2, subject: "B", status: "in_progress", priority: "medium" },
        ],
        nextId: 3,
      },
      {
        tasks: [{ id: 1, subject: " A ", status: "pending", priority: "medium" }],
        nextId: 2,
      },
      {
        tasks: [{ id: 1, subject: "A\nB", status: "pending", priority: "medium" }],
        nextId: 2,
      },
      {
        tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium", deleted: true }],
        nextId: 2,
      },
      {
        tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium" }],
        nextId: 2,
        error: "boom",
      },
      {
        tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium", activeForm: 5 }],
        nextId: 2,
      },
    ];
    for (const bad of badSnapshots) {
      const res = validateTodoSnapshot(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("invalid_snapshot");
    }
  });

  it("normalizes params without a snapshot and exposes predicates", () => {
    const normalized = normalizeTodoActionParams({
      action: "create",
      subject: "  Hello  ",
    });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.params).toEqual({
        action: "create",
        subject: "Hello",
        status: "pending",
        priority: "medium",
      });
    }
    expect(isTodoAction("create")).toBe(true);
    expect(isTodoAction("toggle")).toBe(false);
    expect(isTodoAction(1)).toBe(false);
    expect(isTodoStatus("in_progress")).toBe(true);
    expect(isTodoStatus("done")).toBe(false);
    expect(isTodoPriority("low")).toBe(true);
    expect(isTodoPriority("urgent")).toBe(false);
  });
});
