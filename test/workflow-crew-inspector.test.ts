import { describe, expect, it } from "vitest";
import { readInspections } from "../src/forge/workflows/inspector.js";

function inspect(mode: "crew" | "swarm", wave?: Record<string, number>) {
  const task = { id: "task-a", description: "Do work", dependencies: [], claims: [], acceptance: [], state: "ready", attempts: [] };
  const state = { session: "session-a", object: "object", mode, paused: false, stopped: false, generation: 1, consumed: [], wave,
    swarm: { runId: "run-a", seats: 4, tasks: [task] } };
  return readInspections("session-a", [state] as never, [], {} as never, "run", 1, ".")[0]!.nodes[0]!;
}

describe("workflow inspection wave labels", () => {
  it("shows actual Crew wave and marks absent wave unknown", () => {
    expect(inspect("crew", { "task-a": 2 }).summary).toMatch(/(?:Wave|波次) 2/);
    expect(inspect("crew").summary).toMatch(/(?:unknown|未知)/);
  });
  it("does not label Swarm tasks as Crew waves", () => {
    expect(inspect("swarm", { "task-a": 2 }).summary).not.toMatch(/(?:Wave|波次) 2/);
  });
});
