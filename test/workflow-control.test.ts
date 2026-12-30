import { describe, expect, it, vi } from "vitest";
import { editPlanProgress, parseRunLimit, progressChanges, showRunControls } from "../src/ui/workflow-control.js";
const snapshot = { version: "v1", editable: true, tasks: [{ id: "a", text: "A", done: false }, { id: "b", text: "B", done: true }] };
const context = (select: ReturnType<typeof vi.fn>, input = vi.fn(), confirm = vi.fn()) => ({ hasUI: true, mode: "rpc", ui: { select, input, confirm } }) as never;
describe("workflow controls", () => {
  it("preserves original and computes both toggle directions", () => {
    const draft = snapshot.tasks.map(x => ({ ...x, done: !x.done }));
    expect(progressChanges(snapshot, draft)).toEqual([{ id: "a", done: true }, { id: "b", done: false }]);
    expect(snapshot.tasks[0]!.done).toBe(false);
    expect(() => progressChanges(snapshot, [{ id: "a", text: "changed", done: true }])).toThrow();
  });
  it("saves with captured version; propagates conflicts", async () => {
    const save = vi.fn().mockRejectedValue(new Error("conflict"));
    const ctx = context(vi.fn().mockResolvedValueOnce("1. [ ] A").mockResolvedValueOnce("Save"));
    await expect(editPlanProgress(ctx, { read: async () => snapshot, save, alive: () => true })).rejects.toThrow("conflict");
    expect(ctx.ui.select).toHaveBeenCalledWith("Plan progress · project file · v1", expect.any(Array));
    expect(save).toHaveBeenCalledWith("v1", [{ id: "a", done: true }]);
  });
  it("discards and disallows read-only save", async () => {
    const save = vi.fn();
    expect(await editPlanProgress(context(vi.fn().mockResolvedValue("Cancel")), { read: async () => snapshot, save, alive: () => true })).toBe("cancelled");
    expect(await editPlanProgress(context(vi.fn().mockResolvedValue(undefined)), { read: async () => ({ ...snapshot, editable: false }), save, alive: () => true })).toBe("cancelled");
    expect(save).not.toHaveBeenCalled();
  });
  it("validates limits and uses explicit clear", async () => {
    expect(parseRunLimit("unlimited")).toBe("unlimited"); expect(parseRunLimit("8")).toBe(8);
    for (const value of ["0", "-1", "1.1", "Infinity"]) expect(() => parseRunLimit(value)).toThrow();
    const setLimit = vi.fn(); const select = vi.fn().mockResolvedValueOnce("Clear this run limit").mockResolvedValueOnce("Back");
    await showRunControls(context(select, vi.fn(), vi.fn().mockResolvedValue(true)), { alive: () => true, read: async () => ({ title: "run", details: [], actions: [], limit: "3" }), execute: vi.fn(), setLimit });
    expect(setLimit).toHaveBeenCalledWith(undefined);
  });
});
