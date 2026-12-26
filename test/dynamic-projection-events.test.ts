import { expect, it, vi } from "vitest";
import { inspectDynamic, readCandidate, type DynamicHost } from "../src/forge/workflows/dynamic/entry.js";
import type { WidgetState } from "../src/forge/workflows/workflow-widget.js";
import { WorkflowWidget } from "../src/ui/workflow-widget.js";

function root(id: string): WidgetState {
  return { session: "s", object: id, rootId: id, generation: 1, mode: "solo", stopped: false, paused: false, consumed: [],
    composite: { record: { sessionId: "s", rootId: id, objectId: id, proposal: { adapterId: "dynamic.test" } } },
    dynamic: { expanded: 4, accepted: 2, artifacts: 1, waiting: "answer" } } as unknown as WidgetState;
}

it("Dynamic projection prioritizes Goal and isolates a damaged checkpoint", () => {
  const service = { inspect: (sessionId: string, rootId: string) => ({ sessionId, rootId, goal: rootId === "good" ? {} : null }) };
  const host: DynamicHost = { isWorker: () => false, candidate: vi.fn(), progress: () => root("good").dynamic!,
    details(_, id) { if (id === "bad") throw Error("private"); return { status: "waiting", questions: [] }; } };
  const rows = inspectDynamic(service as never, "s", [root("bad"), root("good")], host);
  expect(rows).toMatchObject([{ runId: "good", nextAction: "/dynamic answer good <requestId> <JSON>" },
    { runId: "bad", status: "blocked", nextAction: "/dynamic history bad" }]);
  expect(JSON.stringify(rows)).not.toContain("private");
});

it("Dynamic delegation refuses a Worker before reading a candidate", () => {
  const candidate = vi.fn();
  expect(() => readCandidate("{}", "s", { candidate, isWorker: () => true })).toThrow(/main session/);
  expect(candidate).not.toHaveBeenCalled();
});

it("Dynamic RPC widget updates, withdraws and fences a queued old event", async () => {
  const widget = new WorkflowWidget(), setWidget = vi.fn(), state = root("review");
  let change = () => {};
  const ctx = { hasUI: true, mode: "rpc", sessionManager: { getSessionId: () => "s" }, ui: { setWidget } };
  widget.bind(ctx as never, () => [state], refresh => { change = refresh; return () => {}; });
  state.dynamic!.accepted++;
  change(); await Promise.resolve();
  expect(setWidget.mock.calls.map(([, lines]) => lines.join(" "))).toEqual([expect.stringContaining("2/4"), expect.stringContaining("3/4")]);
  expect(JSON.stringify(setWidget.mock.calls)).not.toContain("\\u001b");
  change();
  widget.bind({ ...ctx, hasUI: false } as never, () => [state], vi.fn());
  await Promise.resolve();
  expect(setWidget).toHaveBeenCalledTimes(3);
  expect(setWidget).toHaveBeenLastCalledWith("pi-forge-workflows", undefined, { placement: "aboveEditor" });
});
