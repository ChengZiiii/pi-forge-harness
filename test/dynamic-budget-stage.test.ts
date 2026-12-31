import { expect, it } from "vitest";
import { reserve } from "../src/forge/workflows/dynamic/recovery.js";
import type { DynamicRoot } from "../src/forge/workflows/dynamic/store.js";
import type { Journal } from "../src/forge/workflows/dynamic/recovery.js";

it("charges one step per stage instance, not per child task", () => {
  const state: Journal = { attempts: [], instances: [] };
  const current = { root: "root", definition: { revision: "rev", preview: {
    program: { limits: { attempts: 3, steps: 2 } }, nodes: { stage: { step: { op: "stage" } } },
  } } } as unknown as DynamicRoot<Journal>;
  reserve(state, current, "stage", ["body/stage", "a"], "a", "a");
  reserve(state, current, "stage", ["body/stage", "b"], "b", "b");
  expect(() => reserve(state, current, "final", ["final/check"], "check", "check")).not.toThrow();
  expect(state.attempts).toHaveLength(3);
});
