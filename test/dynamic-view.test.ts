import { expect, it } from "vitest";
import { dynamicRoots, inspectDynamic } from "../src/forge/workflows/dynamic/entry.js";
import { projectWorkflowWidget, type WidgetState } from "../src/forge/workflows/workflow-widget.js";
const root = { session: "s", object: "root", rootId: "r", generation: 1, mode: "solo", stopped: false, paused: false, consumed: [],
  composite: { record: { sessionId: "s", rootId: "r", objectId: "root", proposal: { adapterId: "dynamic.test" } } },
  dynamic: { expanded: 4, accepted: 2, artifacts: 1, waiting: "verification" } } as unknown as WidgetState;
it("isolates sessions, children and prior generations", () => {
  const states = [root, { ...root, object: "child" }, { ...root, generation: 0 }];
  expect([...dynamicRoots(states, "s").values()]).toEqual([root]);
  expect(dynamicRoots(states, "other").size).toBe(0);
  const service = { inspect: () => ({ sessionId: "s", rootId: "r", reasons: ["verify"], nextAction: "inspect receipt" }) };
  expect(inspectDynamic(service as never, "s", states)).toMatchObject([{ runId: "r", reasons: ["verify"], nextAction: "inspect receipt" }]);
});
it("renders only summary facts, never mutates the snapshot", () => {
  const before = structuredClone(root);
  const project = (session: string) => projectWorkflowWidget([root], session, 0, "zh").lines;
  expect(project("s")[0]).toMatch(/Dynamic.*2\/4.*核实原回执.*dynamic list/);
  expect(project("other")).toEqual([]);
  expect(root).toEqual(before);
});
it("isolates a failed projection and keeps other roots visible", () => {
  const damaged = { ...root, object: "bad", get dynamic(): never { throw new Error("private"); } };
  const lines = projectWorkflowWidget([damaged, root], "s", 0, "en").lines;
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/Dynamic root.*verify original receipt/);
});
