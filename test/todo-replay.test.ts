import { describe, expect, it } from "vitest";
import {
  decodeTodoDetails,
  recoverTodoFromBranch,
} from "../src/todo/replay.js";
import type { TodoPriority, TodoStatus, TodoTask } from "../src/todo/state.js";

function task(
  id: number,
  subject: string,
  status: TodoStatus = "pending",
  priority: TodoPriority = "medium",
  activeForm?: string,
): TodoTask {
  return {
    id,
    subject,
    status,
    priority,
    ...(activeForm !== undefined ? { activeForm } : {}),
  };
}

function forgedDetails(
  action: string,
  params: Record<string, unknown>,
  tasks: TodoTask[],
  nextId: number,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    source: "pi-forge",
    version: 1,
    action,
    params,
    nextId,
    tasks,
    todos: tasks.map((t) => ({
      id: t.id,
      content: t.subject,
      status: t.status,
      priority: t.priority,
    })),
    ...extra,
  };
}

function toolMessage(
  details: unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    role: "toolResult",
    toolName: "todo",
    isError: false,
    details,
    ...overrides,
  };
}

function entry(
  details: unknown,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: "message", message: toolMessage(details, overrides) };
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

const create1Details = forgedDetails(
  "create",
  { action: "create", subject: "A", status: "pending", priority: "medium" },
  [task(1, "A")],
  2,
);

const create1and2Details = forgedDetails(
  "create",
  { action: "create", subject: "B", status: "pending", priority: "medium" },
  [task(1, "A"), task(2, "B")],
  3,
);

const update1StartedDetails = forgedDetails(
  "update",
  { action: "update", id: 1, status: "in_progress" },
  [task(1, "A", "in_progress", "high", "Doing A"), task(2, "B")],
  3,
);

describe("decodeTodoDetails", () => {
  it("decodes a valid v1 snapshot and ignores derived todos", () => {
    const details = forgedDetails(
      "update",
      { action: "update", id: 1, status: "in_progress" },
      [task(1, "A", "in_progress", "high", "Doing A")],
      2,
      { todos: [{ id: 999, content: "tampered", status: "pending" }] },
    );
    const decoded = decodeTodoDetails(details);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.action).toBe("update");
    expect(decoded.params).toEqual({ action: "update", id: 1, status: "in_progress" });
    expect(decoded.snapshot).toEqual({
      tasks: [task(1, "A", "in_progress", "high", "Doing A")],
      nextId: 2,
    });
    expect(Object.isFrozen(decoded.snapshot)).toBe(true);

    const withoutTodos = { ...create1Details };
    delete (withoutTodos as Record<string, unknown>).todos;
    const decodedWithoutTodos = decodeTodoDetails(withoutTodos);
    expect(decodedWithoutTodos.ok).toBe(true);
  });

  it("rejects only-todos details and corrupt v1 fields", () => {
    const onlyTodos = {
      source: "pi-forge",
      version: 1,
      action: "list",
      params: { action: "list" },
      nextId: 2,
      todos: [{ id: 1, content: "A", status: "pending", priority: "medium" }],
    };
    const decoded = decodeTodoDetails(onlyTodos);
    expect(decoded.ok).toBe(false);
    if (!decoded.ok) expect(decoded.code).toBe("invalid_snapshot");
  });

  it("classifies invalid details, errors, foreign sources, and versions", () => {
    const cases: Array<[unknown, string]> = [
      [null, "invalid_details"],
      ["text", "invalid_details"],
      [[], "invalid_details"],
      [forgedDetails("list", { action: "list" }, [], 1, { error: "boom" }), "failed_result"],
      [forgedDetails("list", { action: "list" }, [], 1, { error: { message: "x" } }), "failed_result"],
      [{ ...create1Details, source: "other" }, "foreign_source"],
      [(() => {
        const d = { ...create1Details };
        delete (d as Record<string, unknown>).source;
        return d;
      })(), "foreign_source"],
      [{ ...create1Details, version: 2 }, "unsupported_version"],
      [{ ...create1Details, version: 3.5 }, "unsupported_version"],
      [{ ...create1Details, version: 0 }, "invalid_version"],
      [{ ...create1Details, version: "1" }, "invalid_version"],
      [(() => {
        const d = { ...create1Details };
        delete (d as Record<string, unknown>).version;
        return d;
      })(), "invalid_version"],
      [{ ...create1Details, action: "toggle" }, "invalid_action"],
      [(() => {
        const d = { ...create1Details };
        delete (d as Record<string, unknown>).action;
        return d;
      })(), "invalid_action"],
      [{ ...create1Details, action: "list" }, "invalid_action"],
      [{ ...create1Details, params: undefined }, "invalid_params"],
      [{ ...create1Details, params: "create" }, "invalid_params"],
      [forgedDetails("update", { action: "update", id: 1 }, [task(1, "A")], 2), "invalid_params"],
      [
        forgedDetails(
          "create",
          { action: "create", subject: "A", extra: true },
          [task(1, "A")],
          2,
        ),
        "invalid_params",
      ],
      [{ ...create1Details, tasks: undefined }, "invalid_snapshot"],
      [forgedDetails("create", { action: "create", subject: "A" }, [task(1, "A")], 1), "invalid_snapshot"],
      [
        forgedDetails(
          "list",
          { action: "list" },
          [task(1, "A"), task(1, "B")],
          3,
        ),
        "invalid_snapshot",
      ],
      [
        forgedDetails(
          "list",
          { action: "list" },
          [task(1, "A", "in_progress"), task(2, "B", "in_progress")],
          3,
        ),
        "invalid_snapshot",
      ],
    ];
    for (const [details, code] of cases) {
      const decoded = decodeTodoDetails(details);
      expect(decoded.ok).toBe(false);
      if (!decoded.ok) expect(decoded.code).toBe(code);
    }
  });
});

describe("recoverTodoFromBranch", () => {
  it("accepts an empty branch and starts at empty/nextId 1", () => {
    const result = recoverTodoFromBranch([]);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.snapshot).toEqual({ tasks: [], nextId: 1 });
    expect(result.diagnostics).toEqual([]);
  });

  it("recovers the latest valid snapshot from ancestors and sibling branches", () => {
    const branchA = [entry(create1Details), entry(create1and2Details)];
    const latestA = recoverTodoFromBranch(branchA);
    expect(latestA.status).toBe("ok");
    if (latestA.status === "ok") {
      expect(latestA.snapshot.tasks.map((t) => t.id)).toEqual([1, 2]);
      expect(latestA.snapshot.nextId).toBe(3);
      expect(latestA.diagnostics).toEqual([]);
    }

    // Fork point after task 1; sibling branch does not inherit task 2 or nextId 3.
    const branchB = [entry(create1Details)];
    const latestB = recoverTodoFromBranch(branchB);
    expect(latestB.status).toBe("ok");
    if (latestB.status === "ok") {
      expect(latestB.snapshot.tasks.map((t) => t.id)).toEqual([1]);
      expect(latestB.snapshot.nextId).toBe(2);
    }

    // Branch B clears then creates C: recovery keeps nextId progression from B.
    const clearB = forgedDetails("clear", { action: "clear" }, [], 2);
    const createCB = forgedDetails(
      "create",
      { action: "create", subject: "C", status: "pending", priority: "medium" },
      [task(2, "C")],
      3,
    );
    const latestCB = recoverTodoFromBranch([
      entry(create1Details),
      entry(clearB),
      entry(createCB),
    ]);
    expect(latestCB.status).toBe("ok");
    if (latestCB.status === "ok") {
      expect(latestCB.snapshot.tasks.map((t) => t.id)).toEqual([2]);
      expect(latestCB.snapshot.nextId).toBe(3);
    }

    // Empty snapshot from clear is a valid terminal state.
    const cleared = recoverTodoFromBranch([entry(create1and2Details), entry(clearB)]);
    expect(cleared.status).toBe("ok");
    if (cleared.status === "ok") {
      expect(cleared.snapshot).toEqual({ tasks: [], nextId: 2 });
    }
  });

  it("recovers update snapshots and accepts both wrapper shapes", () => {
    const withType = recoverTodoFromBranch([
      entry(create1and2Details),
      entry(update1StartedDetails),
    ]);
    expect(withType.status).toBe("ok");
    if (withType.status === "ok") {
      expect(withType.snapshot.tasks[0]).toEqual(
        task(1, "A", "in_progress", "high", "Doing A"),
      );
      expect(withType.snapshot.tasks[1]).toEqual(task(2, "B"));
    }

    const withoutType = recoverTodoFromBranch([
      { message: toolMessage(update1StartedDetails) },
    ]);
    expect(withoutType.status).toBe("ok");
    if (withoutType.status === "ok") {
      expect(withoutType.snapshot).toEqual(withType.status === "ok" ? withType.snapshot : null);
    }

    // Custom / non-message / non-toolResult / foreign tool records are ignored.
    const ignored = recoverTodoFromBranch([
      { type: "custom", message: toolMessage(update1StartedDetails) },
      { type: "custom", customType: "rpiv-todo-state", data: update1StartedDetails },
      { type: "message", message: { role: "assistant", content: "todo" } },
      { type: "message", message: { role: "user", content: "{}" } },
      entry(update1StartedDetails, { toolName: "todowrite" }),
      entry(update1StartedDetails, { toolName: "TodoWrite" }),
      entry(update1StartedDetails, { toolName: "todo " }),
      entry(update1StartedDetails, { role: "user" }),
    ]);
    expect(ignored.status).toBe("ok");
    if (ignored.status === "ok") {
      expect(ignored.snapshot).toEqual({ tasks: [], nextId: 1 });
      expect(ignored.diagnostics).toEqual([]);
    }
  });

  it("skips failed results and details errors with diagnostics, falling back", () => {
    const branch = [
      entry(create1Details),
      entry(update1StartedDetails, { isError: true }),
      entry(update1StartedDetails, { isError: false, details: { ...update1StartedDetails, error: "tool failed" } }),
    ];
    const result = recoverTodoFromBranch(branch);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.snapshot).toEqual({ tasks: [task(1, "A")], nextId: 2 });
      expect(result.diagnostics.map((d) => d.code)).toEqual([
        "failed_result",
        "failed_result",
      ]);
      expect(result.diagnostics.map((d) => d.index)).toEqual([1, 2]);
    }

    const onlyFailed = recoverTodoFromBranch([
      entry(create1Details, { isError: true }),
    ]);
    expect(onlyFailed.status).toBe("ok");
    if (onlyFailed.status === "ok") {
      expect(onlyFailed.snapshot).toEqual({ tasks: [], nextId: 1 });
      expect(onlyFailed.diagnostics[0]?.code).toBe("failed_result");
    }
  });

  it("skips foreign same-name and corrupt v1 records with diagnostics", () => {
    const foreign = forgedDetails(
      "create",
      { action: "create", subject: "X", status: "pending", priority: "medium" },
      [task(1, "X")],
      2,
      { source: "other-ext" },
    );
    const corruptDuplicateId = forgedDetails(
      "list",
      { action: "list" },
      [task(1, "A"), task(1, "B")],
      3,
    );
    const corruptNextId = forgedDetails(
      "list",
      { action: "list" },
      [task(1, "A")],
      1,
    );
    const corruptAction = { ...create1Details, action: undefined };

    const result = recoverTodoFromBranch([
      entry(create1Details),
      entry(foreign),
      entry(corruptDuplicateId),
      entry(corruptNextId),
      entry(corruptAction),
    ]);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.snapshot).toEqual({ tasks: [task(1, "A")], nextId: 2 });
    expect(result.diagnostics.map((d) => d.code)).toEqual([
      "foreign_source",
      "invalid_snapshot",
      "invalid_snapshot",
      "invalid_action",
    ]);
    expect(result.diagnostics.map((d) => d.index)).toEqual([1, 2, 3, 4]);

    const allBad = recoverTodoFromBranch([entry(foreign), entry(corruptDuplicateId)]);
    expect(allBad.status).toBe("ok");
    if (allBad.status === "ok") {
      expect(allBad.snapshot).toEqual({ tasks: [], nextId: 1 });
      expect(allBad.diagnostics).toHaveLength(2);
    }

    // Regression: an output-policy truncation marker string mixed into the
    // tasks array must be rejected as a whole snapshot, never crash recovery.
    const truncatedArray = forgedDetails(
      "list",
      { action: "list" },
      ["[truncated]" as unknown as TodoTask],
      2,
    );
    const mixedArray = recoverTodoFromBranch([
      entry(create1Details),
      entry(truncatedArray),
    ]);
    expect(mixedArray.status).toBe("ok");
    if (mixedArray.status === "ok") {
      expect(mixedArray.snapshot).toEqual({ tasks: [task(1, "A")], nextId: 2 });
      expect(mixedArray.diagnostics.map((d) => d.code)).toEqual([
        "invalid_snapshot",
      ]);
    }
  });

  it("blocks with unsupported when the latest Forge snapshot uses a newer version", () => {
    const v2 = { ...create1and2Details, version: 2 };
    const result = recoverTodoFromBranch([
      entry(create1Details),
      entry(update1StartedDetails),
      entry(v2),
    ]);
    expect(result.status).toBe("unsupported");
    expect("snapshot" in result).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toEqual([
      "unsupported_version",
    ]);

    // A corrupt newer v1 does not hide an unsupported older v2.
    const corruptV1 = { ...update1StartedDetails, tasks: [task(1, "A"), task(1, "B")] };
    const mixed = recoverTodoFromBranch([
      entry(create1Details),
      entry(v2),
      entry(corruptV1),
    ]);
    expect(mixed.status).toBe("unsupported");
    expect(mixed.diagnostics.map((d) => d.code)).toEqual([
      "unsupported_version",
      "invalid_snapshot",
    ]);
    expect(mixed.diagnostics.map((d) => d.index)).toEqual([1, 2]);

    // A newer valid v1 wins over an older v2 record.
    const v1OverV2 = recoverTodoFromBranch([
      entry(create1Details),
      entry(v2),
      entry(update1StartedDetails),
    ]);
    expect(v1OverV2.status).toBe("ok");
    if (v1OverV2.status === "ok") {
      expect(v1OverV2.snapshot.tasks[0].status).toBe("in_progress");
    }

    // A failed v2 result is still skipped as failed, not treated as unsupported.
    const failedV2 = recoverTodoFromBranch([
      entry(create1Details),
      entry(v2, { isError: true }),
    ]);
    expect(failedV2.status).toBe("ok");
    if (failedV2.status === "ok") {
      expect(failedV2.diagnostics[0]?.code).toBe("failed_result");
    }
  });

  it("returns unreadable for bad input or a throwing reader", () => {
    for (const input of [null, undefined, {}, "branch", 42]) {
      const result = recoverTodoFromBranch(input);
      expect(result.status).toBe("unreadable");
      expect("snapshot" in result).toBe(false);
      expect(result.diagnostics[0]?.code).toBe("unreadable_branch");
    }
    const throwing = recoverTodoFromBranch(() => {
      throw new Error("session unavailable");
    });
    expect(throwing.status).toBe("unreadable");
    expect(throwing.diagnostics[0]?.code).toBe("unreadable_branch");

    const nonArrayReader = recoverTodoFromBranch(() => ({ nope: true }));
    expect(nonArrayReader.status).toBe("unreadable");

    const reader = recoverTodoFromBranch(() => [entry(create1Details)]);
    expect(reader.status).toBe("ok");
    if (reader.status === "ok") {
      expect(reader.snapshot.tasks).toHaveLength(1);
    }
  });

  it("does not modify the branch entries or append records", () => {
    const branch = deepFreeze([
      entry(create1Details),
      entry(update1StartedDetails, { isError: true }),
      entry(create1and2Details),
    ]);
    const before = JSON.stringify(branch);
    const result = recoverTodoFromBranch(branch);
    expect(result.status).toBe("ok");
    expect(branch).toHaveLength(3);
    expect(JSON.stringify(branch)).toBe(before);

    // Repeated recovery is stable and returns independent frozen snapshots.
    const again = recoverTodoFromBranch(branch);
    expect(again.status).toBe("ok");
    if (result.status === "ok" && again.status === "ok") {
      expect(again.snapshot).toEqual(result.snapshot);
      expect(again.snapshot).not.toBe(result.snapshot);
    }
  });
});
