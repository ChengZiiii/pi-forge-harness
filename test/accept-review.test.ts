import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createAcceptReviewer } from "../src/forge/workflows/accept-review.js";

let isolatedAgentDir: string;

beforeAll(() => {
  isolatedAgentDir = mkdtempSync(join(tmpdir(), "pi-forge-accept-review-trust-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(isolatedAgentDir, { recursive: true, force: true });
});

function setup(options: { mode?: string; checkFailure?: string; stateChange?: "generation" | "report" | "mode"; noReconciler?: boolean; autoWake?: boolean } = {}) {
  const state = {
    mode: options.mode ?? "crew",
    generation: 3,
    swarm: {
      tasks: [{
        id: "t1",
        acceptance: ["proof one", "proof two"],
        state: "reported",
        attempts: [{ report: "worker says done", checkFailure: options.checkFailure }],
      }],
    },
  };
  const current = structuredClone(state);
  const accept = vi.fn();
  const wake = vi.fn();
  const inputs = vi.fn(async (title: string) => `verified ${title}`);
  const confirms: Array<{ title: string; body: string }> = [];
  const confirm = vi.fn(async (title: string, body: string) => { confirms.push({ title, body }); return true; });
  const ctx = {
    hasUI: true,
    cwd: isolatedAgentDir,
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => "session-1" },
    ui: { input: inputs, confirm },
  } as any;
  let reads = 0;
  const reviewer = createAcceptReviewer({
    workflows: {
      getState: () => {
        reads++;
        if (reads === 1) return structuredClone(state);
        if (options.stateChange === "generation") return { ...structuredClone(current), generation: current.generation + 1 };
        if (options.stateChange === "report") current.swarm.tasks[0]!.attempts[0]!.report = "new";
        if (options.stateChange === "mode") return { ...structuredClone(current), mode: "swarm" };
        return structuredClone(current);
      },
    },
    getReconciler: () => options.noReconciler ? undefined : { accept },
    queueGoalWake: wake,
    autoWakeEnabled: () => options.autoWake ?? true,
  });
  return { reviewer, ctx, inputs, confirm, confirms, accept, wake, state };
}

describe("trusted interactive acceptance review", () => {
  it.each(["crew", "swarm"] as const)("collects independent evidence per criterion and confirms %s acceptance", async (mode) => {
    const t = setup({ mode });
    const result = await t.reviewer("obj", "t1", t.ctx);
    expect(result).toEqual({ accepted: true, object: "obj", task: "t1", mode });
    expect(t.inputs).toHaveBeenCalledTimes(2);
    expect(t.confirms).toHaveLength(1);
    expect(t.confirms[0]!.title).toBe(`Accept ${mode} obj/t1?`);
    expect(t.confirms[0]!.body).toContain("proof one: verified Independent evidence for: proof one");
    expect(t.confirms[0]!.body).toContain("proof two: verified Independent evidence for: proof two");
    expect(t.accept).toHaveBeenCalledWith("obj", "t1", [
      "verified Independent evidence for: proof one",
      "verified Independent evidence for: proof two",
    ], { trustedDecision: true });
    expect(t.wake).toHaveBeenCalledWith("session-1");
  });

  it("shows the explicit no-modification warning and only wakes when enabled", async () => {
    const t = setup({ checkFailure: "Pre-existing content already satisfied check: proof.txt" });
    await t.reviewer("obj", "t1", t.ctx);
    expect(t.confirms[0]!.body).toContain("No-modification decision: Pre-existing content already satisfied check: proof.txt");
    expect(t.confirms[0]!.body).toContain("explicit trusted no-modification decision");
    const quiet = setup({ autoWake: false });
    await quiet.reviewer("obj", "t1", quiet.ctx);
    expect(quiet.accept).toHaveBeenCalledOnce();
    expect(quiet.wake).not.toHaveBeenCalled();
  });

  it("refuses unavailable review UI or reconciler before prompting", async () => {
    const noUi = setup();
    await expect(noUi.reviewer("obj", "t1", { ...noUi.ctx, hasUI: false })).rejects.toThrow("Trusted interactive review unavailable");
    const noReconciler = setup({ noReconciler: true });
    await expect(noReconciler.reviewer("obj", "t1", noReconciler.ctx)).rejects.toThrow("Trusted interactive review unavailable");
    expect(noUi.inputs).not.toHaveBeenCalled();
    expect(noUi.accept).not.toHaveBeenCalled();
  });

  it("refuses missing evidence, refusal, and workflow change during review without accepting", async () => {
    const missing = setup();
    missing.inputs.mockResolvedValueOnce("  ");
    await expect(missing.reviewer("obj", "t1", missing.ctx)).rejects.toThrow("Review cancelled or evidence missing");
    expect(missing.confirm).not.toHaveBeenCalled();
    expect(missing.accept).not.toHaveBeenCalled();

    const refused = setup();
    refused.confirm.mockResolvedValueOnce(false);
    await expect(refused.reviewer("obj", "t1", refused.ctx)).rejects.toThrow("Acceptance cancelled by reviewer");
    expect(refused.accept).not.toHaveBeenCalled();
    expect(refused.wake).not.toHaveBeenCalled();

    const sibling = setup({ stateChange: "generation" });
    await sibling.reviewer("obj", "t1", sibling.ctx);
    expect(sibling.accept).toHaveBeenCalledOnce();
    for (const change of ["report", "mode"] as const) {
      const changed = setup({ stateChange: change });
      await expect(changed.reviewer("obj", "t1", changed.ctx)).rejects.toThrow("Workflow changed during review; review again");
      expect(changed.accept).not.toHaveBeenCalled();
      expect(changed.wake).not.toHaveBeenCalled();
    }
  });

  it("refuses tasks without a reviewable report and criteria", async () => {
    const accept = vi.fn();
    const reviewer = createAcceptReviewer({
      workflows: { getState: () => ({ mode: "swarm", generation: 1, swarm: { tasks: [{ id: "t1", acceptance: [], state: "reported", attempts: [{ report: "x" }] }] } }) },
      getReconciler: () => ({ accept }),
      queueGoalWake: vi.fn(),
      autoWakeEnabled: () => true,
    });
    const ctx = { hasUI: true, cwd: isolatedAgentDir, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "s" }, ui: { input: vi.fn(), confirm: vi.fn() } } as any;
    await expect(reviewer("obj", "t1", ctx)).rejects.toThrow("Task has no reviewable report and criteria");
    expect(accept).not.toHaveBeenCalled();
  });

  it("refuses acceptance when the current owner project is not trusted", async () => {
    const t = setup();
    await expect(t.reviewer("obj", "t1", { ...t.ctx, isProjectTrusted: () => false })).rejects.toThrow("Trusted interactive review unavailable");
    expect(t.inputs).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.accept).not.toHaveBeenCalled();
  });
});
