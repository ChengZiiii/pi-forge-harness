import { describe, expect, it, vi } from "vitest";
import {
  buildOverviewSelect,
  overviewActions,
  OVERVIEW_ACTIONS,
  OVERVIEW_LINE_WIDTH,
  sanitizeProjectName,
  summarizeAgentsOverview,
  type AgentsOverviewSnapshot,
} from "../src/agents-overview.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";
import type { WorkflowState } from "../src/forge/workflows/index.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";

const draftPlan = renderPlan(
  {
    goal: "Goal",
    context: "Context",
    approach: "Approach",
    tasks: ["Task"],
    risks: "Risks",
    acceptance: ["Done"],
  },
  "2026-12-19T00:00:00.000Z",
);

function workflow(object: string, overrides: Partial<WorkflowState> = {}): WorkflowState {
  return {
    session: "s1",
    object,
    generation: 1,
    mode: "swarm",
    paused: false,
    stopped: false,
    consumed: [],
    ...overrides,
  };
}

function snapshot(overrides: Partial<AgentsOverviewSnapshot> = {}): AgentsOverviewSnapshot {
  return {
    sessionId: "s1",
    projectName: "C:/work/中文项目",
    agents: {
      ok: true,
      value: [
        { id: "a1", type: "Explore", description: "one", status: "running", toolUses: 0, startedAt: 0 } as any,
        { id: "a2", type: "Explore", description: "two", status: "queued", toolUses: 0, startedAt: 0 } as any,
        { id: "a3", type: "Explore", description: "three", status: "completed", toolUses: 0, startedAt: 0 } as any,
      ],
    },
    workflows: { ok: true, value: [] },
    schedule: { ok: true, value: { active: true, boundSessionId: "s1", load: { readable: true }, jobs: [] } },
    schedulingEnabled: { ok: true, value: true },
    circuit: { ok: true, value: "closed" },
    ...overrides,
  };
}

describe("agents overview projection", () => {
  it("builds one exact plain-text select payload with three lines and six unique single-line labels", () => {
    const snap = snapshot({
      workflows: {
        ok: true,
        value: [
          workflow("p1", { plan: draftPlan, mode: "solo" }),
          workflow("w1", {
            swarm: {
              version: 1,
              runId: "w1",
              owner: "s1",
              objective: "obj",
              revision: 1,
              seats: 2,
              state: "active",
              tasks: [
                { id: "t1", state: "running", attempts: [{ callId: "a1", status: "running" }] } as any,
                { id: "t2", state: "running", attempts: [{ callId: "a1", status: "running" }] } as any,
              ],
              ownedChildren: [],
            },
          }),
        ],
      },
      schedule: { ok: true, value: { active: true, boundSessionId: "s1", load: { readable: true }, jobs: [{ enabled: true }, { enabled: false }] } },
      circuit: { ok: true, value: "open" },
      agents: {
        ok: true,
        value: [
          { id: "a1", type: "Explore", description: "one", status: "running", toolUses: 0, startedAt: 0 } as any,
          { id: "a2", type: "Explore", description: "two", status: "queued", toolUses: 0, startedAt: 0 } as any,
          { id: "a3", type: "Explore", description: "err", status: "error", toolUses: 0, startedAt: 0 } as any,
        ],
      },
    });
    const readForge = vi.fn();
    const readWorkflow = vi.fn();
    snap.readForgeStatus = readForge;
    snap.readWorkflowStates = readWorkflow;

    const payload = buildOverviewSelect(snap, "C:/fallback");
    const again = buildOverviewSelect(snap, "C:/fallback");
    expect(payload.title).toBe(again.title);
    expect(payload.options).toEqual(again.options);
    expect(payload.title).toBe(
      [
        "Pi Forge · 中文项目",
        "Subagents running1 queued1 | Workflows running1 pending1",
        "Schedule enabled1 | Health attention2",
      ].join("\n"),
    );
    expect(payload.title.split("\n")).toHaveLength(3);
    expect(payload.title.split("\n").every(line => visibleWidth(line) <= OVERVIEW_LINE_WIDTH)).toBe(true);
    expect(payload.options).toEqual(overviewActions().map(action => action.label));
    expect(new Set(payload.options).size).toBe(6);
    expect(payload.options).toEqual([
      "Runs",
      "Roles",
      "Workflows",
      "Settings & schedules",
      "Health & diagnostics",
      "Top widget",
    ]);
    expect(payload.options.every(option => option.length > 0 && !/[\r\n]/.test(option))).toBe(true);
    for (const [index, action] of overviewActions().entries()) {
      expect(payload.actions.get(payload.options[index])).toBe(action.id);
    }
    expect(payload.actions.size).toBe(6);
    expect(readForge).not.toHaveBeenCalled();
    expect(readWorkflow).not.toHaveBeenCalled();
  });

  it("keeps title within 60 columns for long CJK project names and strips controls and path leak", () => {
    const long = snapshot({ projectName: "C:\\Users\\secret\\\u001b[31m\u202e" + "很长的项目名称".repeat(20) });
    const payload = buildOverviewSelect(long);
    const lines = payload.title.split("\n");
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    expect(payload.title).not.toContain("Users");
    expect(payload.title).not.toContain("\u001b");
    expect(payload.title).not.toContain("\u202e");
    expect(lines[0]).toContain("Pi Forge · ");
    expect(sanitizeProjectName("  /a/b/plain name  ")).toBe("plain name");
    expect(sanitizeProjectName(undefined)).toBe("");
    expect(payload.options).toHaveLength(6);
    for (const option of payload.options) {
      expect(/\u001b|\u0007|\u202e/.test(option)).toBe(false);
      expect(visibleWidth(option)).toBeGreaterThan(0);
    }
  });

  it("separates unknown, off, ready counts and caps huge counts readably", () => {
    const agents = Array.from({ length: 1200 }, (_, i) => ({
      id: `a${i}`,
      type: "Explore",
      description: "x",
      status: "running",
      toolUses: 0,
      startedAt: 0,
    })) as any[];
    const huge = buildOverviewSelect(
      snapshot({
        agents: { ok: true, value: agents },
        workflows: { ok: false, reason: "budget" },
        schedulingEnabled: { ok: true, value: false },
        schedule: { ok: false, reason: "ignored when disabled" },
        circuit: { ok: false, reason: "circuit unreadable" },
      }),
    );
    expect(huge.title).toBe(
      [
        "Pi Forge · 中文项目",
        "Subagents running999+ queued0 | Workflows unknown",
        "Schedule off | Health unknown",
      ].join("\n"),
    );

    const empty = buildOverviewSelect(
      snapshot({
        projectName: undefined,
        agents: { ok: true, value: [] },
        workflows: { ok: true, value: [] },
        schedule: { ok: true, value: { active: true, load: { readable: true }, jobs: [] } },
      }),
      "C:/fallback/project",
    );
    expect(empty.title).toBe(
      [
        "Pi Forge · project",
        "Subagents running0 queued0 | Workflows running0 pending0",
        "Schedule enabled0 | Health attention0",
      ].join("\n"),
    );
    const noProject = buildOverviewSelect(snapshot({ projectName: "" }));
    expect(noProject.title.split("\n")[0]).toBe("Pi Forge");
  });

  it("counts distinct health attention categories once and never duplicates same-category errors", () => {
    const summary = summarizeAgentsOverview(
      snapshot({
        agents: {
          ok: true,
          value: [
            { id: "e1", status: "error" } as any,
            { id: "e2", status: "error" } as any,
            { id: "r1", status: "running" } as any,
          ],
        },
        schedule: { ok: true, value: { active: false, load: { readable: true }, jobs: [] } },
        schedulingEnabled: { ok: true, value: true },
        circuit: { ok: true, value: "half-open" },
      }),
    );
    expect(summary.health).toEqual({
      kind: "ready",
      attention: 3,
      categories: ["agentError", "schedulerInactive", "circuitOpen"],
    });

    const healthy = summarizeAgentsOverview(snapshot());
    expect(healthy.health).toEqual({ kind: "ready", attention: 0, categories: [] });

    const circuitUnknown = summarizeAgentsOverview(snapshot({ circuit: { ok: false } }));
    expect(circuitUnknown.health.kind).toBe("unknown");
    const agentsUnknown = summarizeAgentsOverview(
      snapshot({ agents: { ok: false, reason: "boom" } }),
    );
    expect(agentsUnknown.health.kind).toBe("unknown");
    const scheduleUnknown = summarizeAgentsOverview(
      snapshot({ schedule: { ok: false, reason: "store" } }),
    );
    expect(scheduleUnknown.health.kind).toBe("unknown");
    const scheduleDisabled = summarizeAgentsOverview(
      snapshot({ schedulingEnabled: { ok: true, value: false }, schedule: { ok: false } }),
    );
    expect(scheduleDisabled.schedule).toEqual({ kind: "off" });
    expect(scheduleDisabled.health).toEqual({ kind: "ready", attention: 0, categories: [] });
  });

  it("reports schedule readability, binding, invalid jobs and inactive scheduler as unknown", () => {
    const enabled = (schedule: AgentsOverviewSnapshot["schedule"]) =>
      summarizeAgentsOverview(snapshot({ schedule })).schedule;
    expect(summarizeAgentsOverview(snapshot({ schedulingEnabled: { ok: false } })).schedule.kind).toBe("unknown");
    expect(summarizeAgentsOverview(snapshot({ schedulingEnabled: { ok: true, value: true }, schedule: { ok: false } })).schedule.kind).toBe("unknown");
    expect(enabled({ ok: true, value: { active: false, load: { readable: true }, jobs: [] } }).kind).toBe("unknown");
    expect(enabled({ ok: true, value: { active: true, boundSessionId: "other", load: { readable: true }, jobs: [] } }).kind).toBe("unknown");
    expect(enabled({ ok: true, value: { active: true, load: { readable: false, reason: "parse" }, jobs: [] } }).kind).toBe("unknown");
    expect(enabled({ ok: true, value: { active: true, load: { readable: true }, jobs: "bad" as any } }).kind).toBe("unknown");
    expect(enabled({ ok: true, value: { active: true, load: { readable: true }, jobs: [{ enabled: "yes" }] } }).kind).toBe("unknown");
    expect(enabled({ ok: true, value: { active: true, load: { readable: true }, jobs: [{ enabled: true }, { enabled: false }, { enabled: true }] } })).toEqual({ kind: "ready", enabled: 2, total: 3 });
    expect(enabled({ ok: true, value: { active: true, boundSessionId: "s1", load: { readable: true }, jobs: [] } })).toEqual({ kind: "ready", enabled: 0, total: 0 });
  });

  it("counts workflow execution by distinct objects with verified running records and draft plans", () => {
    const records = [
      { id: "r1", status: "running" } as any,
      { id: "q1", status: "queued" } as any,
      { id: "d1", status: "completed" } as any,
    ];
    const summary = summarizeAgentsOverview(
      snapshot({
        agents: { ok: true, value: records },
        workflows: {
          ok: true,
          value: [
            workflow("multi", {
              swarm: {
                version: 1, runId: "multi", owner: "s1", objective: "o", revision: 1, seats: 2, state: "active", ownedChildren: [],
                tasks: [
                  { id: "a", state: "running", attempts: [{ callId: "r1", status: "running" }] } as any,
                  { id: "b", state: "running", attempts: [{ callId: "r1", status: "running" }] } as any,
                ],
              },
            }),
            workflow("queued", {
              swarm: {
                version: 1, runId: "queued", owner: "s1", objective: "o", revision: 1, seats: 2, state: "active", ownedChildren: [],
                tasks: [{ id: "a", state: "running", attempts: [{ callId: "q1", status: "running" }] } as any],
              },
            }),
            workflow("draft", { mode: "solo", plan: draftPlan }),
            workflow("approved", { mode: "solo", plan: draftPlan.replace("status: draft", "status: approved") }),
            workflow("stopped", { stopped: true, plan: draftPlan }),
            workflow("goal", { mode: "solo", goal: { maxMinutes: 5, elapsedMinutes: 0, turnsUsed: 0, maxTurns: 3, noProgress: 0 } }),
          ],
        },
      }),
    );
    expect(summary.workflows).toEqual({ kind: "ready", running: 1, pendingApproval: 1 });
  });

  it("marks workflows unknown when active task record is missing, conflicts, or is malformed", () => {
    const runningTask = (callId: string, taskState = "running", attemptStatus = "running") =>
      workflow("w", {
        swarm: {
          version: 1, runId: "w", owner: "s1", objective: "o", revision: 1, seats: 1, state: "active", ownedChildren: [],
          tasks: [{ id: "t", state: taskState, attempts: [{ callId, status: attemptStatus }] } as any],
        },
      });
    const missing = summarizeAgentsOverview(
      snapshot({ agents: { ok: true, value: [] }, workflows: { ok: true, value: [runningTask("gone")] } }),
    );
    expect(missing.workflows.kind).toBe("unknown");
    const conflict = summarizeAgentsOverview(
      snapshot({
        agents: { ok: true, value: [{ id: "c1", status: "completed" } as any] },
        workflows: { ok: true, value: [runningTask("c1")] },
      }),
    );
    expect(conflict.workflows.kind).toBe("unknown");
    const queuedOnly = summarizeAgentsOverview(
      snapshot({
        agents: { ok: true, value: [{ id: "q1", status: "queued" } as any] },
        workflows: { ok: true, value: [runningTask("q1")] },
      }),
    );
    expect(queuedOnly.workflows).toEqual({ kind: "ready", running: 0, pendingApproval: 0 });
    const reported = summarizeAgentsOverview(
      snapshot({
        agents: { ok: true, value: [{ id: "q1", status: "queued" } as any] },
        workflows: { ok: true, value: [runningTask("q1", "reported", "completed")] },
      }),
    );
    expect(reported.workflows).toEqual({ kind: "ready", running: 0, pendingApproval: 0 });
    const malformed = summarizeAgentsOverview(
      snapshot({ workflows: { ok: true, value: [{ object: 1 } as any] } }),
    );
    expect(malformed.workflows.kind).toBe("unknown");
    const noCallId = summarizeAgentsOverview(
      snapshot({
        agents: { ok: true, value: [{ id: "r1", status: "running" } as any] },
        workflows: { ok: true, value: [workingTaskNoCallId()] },
      }),
    );
    expect(noCallId.workflows.kind).toBe("unknown");
  });

  it("marks workflows unknown for unreadable drafts", () => {
    const bad = workflow("bad", { mode: "solo", plan: "not a plan" });
    const summary = summarizeAgentsOverview(
      snapshot({ workflows: { ok: true, value: [bad] } }),
    );
    expect(summary.workflows.kind).toBe("unknown");
  });

  it("localizes overview title, options, and action mapping when language is Chinese", () => {
    setLanguage("zh");
    try {
      const snap = snapshot({
        workflows: {
          ok: true,
          value: [
            workflow("w1", {
              swarm: {
                version: 1,
                runId: "w1",
                owner: "s1",
                objective: "obj",
                revision: 1,
                seats: 2,
                state: "active",
                tasks: [
                  { id: "t1", state: "running", attempts: [{ callId: "a1", status: "running" }] } as any,
                ],
                ownedChildren: [],
              },
            }),
          ],
        },
        schedule: { ok: true, value: { active: true, boundSessionId: "s1", load: { readable: true }, jobs: [{ enabled: true }] } },
        circuit: { ok: true, value: "open" },
      });
      const payload = buildOverviewSelect(snap, "C:/fallback/project");
      expect(payload.title).toBe(
        [
          "Pi Forge · 中文项目",
          "子代理 运行1 排队1 | 工作流 执行1 待审0",
          "定时任务 启用1 | 健康检查 注意1",
        ].join("\n"),
      );
      expect(payload.options).toEqual(overviewActions().map(action => action.label));
      expect(payload.options).toEqual([
        "运行管理",
        "角色",
        "工作流",
        "设置与定时任务",
        "健康检查与诊断",
        "顶部统计栏",
      ]);
      for (const [index, action] of OVERVIEW_ACTIONS.entries()) {
        expect(payload.actions.get(payload.options[index])).toBe(action.id);
      }
    } finally {
      resetLanguage();
    }
  });
});

function workingTaskNoCallId(): WorkflowState {
  return workflow("w", {
    swarm: {
      version: 1, runId: "w", owner: "s1", objective: "o", revision: 1, seats: 1, state: "active", ownedChildren: [],
      tasks: [{ id: "t", state: "running", attempts: [{ status: "running" }] } as any],
    },
  });
}
