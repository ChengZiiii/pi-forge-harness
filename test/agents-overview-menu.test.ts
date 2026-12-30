import { beforeEach, describe, expect, it, vi } from "vitest";
import { overviewActions, type AgentsOverviewSnapshot } from "../src/agents-overview.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";

vi.mock("../src/forge/pool/role-target.js", () => ({
  resolveRoleEnvironment: vi.fn(() => ({ cwd: "C:/work/project" })),
}));
vi.mock("../src/forge/pool/role-receipt.js", () => ({
  reloadRoleRegistry: vi.fn(async () => ({ status: "reloaded" })),
}));
vi.mock("../src/ui/agent-list-views.js", () => ({
  showAllAgentsList: vi.fn(async () => {}),
  showRunningAgents: vi.fn(async () => {}),
}));
vi.mock("../src/ui/agent-dashboard.js", () => ({
  showAgentDashboard: vi.fn(async () => {}),
}));
vi.mock("../src/ui/agent-detail.js", () => ({
  showAgentPermissions: vi.fn(async () => {}),
}));
vi.mock("../src/ui/agent-viewer.js", () => ({
  viewAgentConversation: vi.fn(async () => {}),
}));
vi.mock("../src/ui/agent-wizards.js", () => ({
  showCreateWizard: vi.fn(async () => {}),
}));
vi.mock("../src/ui/health-view.js", () => ({
  showHealth: vi.fn(async () => {}),
}));
vi.mock("../src/ui/schedule-menu.js", () => ({
  showSchedulesMenu: vi.fn(async () => {}),
}));
vi.mock("../src/ui/settings-menu.js", () => ({
  notifyApplied: vi.fn(),
  showSettings: vi.fn(async () => {}),
}));
vi.mock("../src/forge/workflows/commands.js", () => ({
  renderWorkflowPanel: vi.fn((state: any) => `panel:${state.object}`),
}));
vi.mock("../src/forge/workflows/goal-dashboard.js", () => ({
  renderGoalDashboard: vi.fn((state: any) => `goal:${state.object}`),
}));
vi.mock("../src/agent-registry.js", () => ({
  isSchedulingBlocked: vi.fn(() => false),
  isFreeModelsOnly: vi.fn(() => false),
  isShowAgentTopWidget: vi.fn(() => false),
  setShowAgentTopWidget: vi.fn(),
}));

import { isAgentsMenuBusy, showAgentsMenu, type AgentsMenuDeps } from "../src/output-handler.js";
import { reloadRoleRegistry } from "../src/forge/pool/role-receipt.js";
import { showAllAgentsList, showRunningAgents } from "../src/ui/agent-list-views.js";
import { showCreateWizard } from "../src/ui/agent-wizards.js";
import { showHealth } from "../src/ui/health-view.js";
import { showSchedulesMenu } from "../src/ui/schedule-menu.js";
import { notifyApplied, showSettings } from "../src/ui/settings-menu.js";
import { renderWorkflowPanel } from "../src/forge/workflows/commands.js";
import { isSchedulingBlocked, isFreeModelsOnly, isShowAgentTopWidget, setShowAgentTopWidget } from "../src/agent-registry.js";
import type { WorkflowState } from "../src/forge/workflows/index.js";

const LABELS = overviewActions().map(action => action.label);

function workflow(object: string, overrides: Partial<WorkflowState> = {}): WorkflowState {
  return {
    session: "s1",
    object,
    generation: 1,
    mode: "solo",
    paused: false,
    stopped: false,
    consumed: [],
    ...overrides,
  };
}

function snapshot(overrides: Partial<AgentsOverviewSnapshot> = {}): AgentsOverviewSnapshot {
  return {
    sessionId: "s1",
    projectName: "C:/work/project",
    fence: "f1",
    agents: { ok: true, value: [] },
    workflows: { ok: true, value: [] },
    schedule: { ok: true, value: { active: true, boundSessionId: "s1", load: { readable: true }, jobs: [] } },
    schedulingEnabled: { ok: true, value: true },
    circuit: { ok: true, value: "closed" },
    ...overrides,
  };
}

type Harness = ReturnType<typeof makeHarness>;

function makeHarness(options: {
  answers?: Array<string | undefined>;
  snapshot?: AgentsOverviewSnapshot;
  mode?: "tui" | "rpc";
  session?: { id: string };
  isCurrent?: (ctx: unknown, snap: AgentsOverviewSnapshot) => boolean;
  readWorkflowStates?: AgentsMenuDeps["overview"] extends infer O ? O extends { readWorkflowStates?: infer R } ? R : never : never;
  showWorkflowStatus?: NonNullable<AgentsMenuDeps["overview"]>["showWorkflowStatus"];
} = {}) {
  const answers = [...(options.answers ?? [])];
  const session = options.session ?? { id: "s1" };
  const selects: Array<{ title: string; options: string[] }> = [];
  const editors: Array<{ title: string; text: string }> = [];
  const notify = vi.fn();
  const custom = vi.fn(async () => undefined);
  const ctx: any = {
    mode: options.mode ?? "tui",
    hasUI: true,
    cwd: "C:/work/project",
    sessionManager: {
      getSessionId: () => session.id,
      getBranch: () => [],
    },
    modelRegistry: {},
    ui: {
      select: vi.fn(async (title: string, options: string[]) => {
        selects.push({ title, options });
        return answers.shift();
      }),
      editor: vi.fn(async (title: string, text: string) => {
        editors.push({ title, text });
        return undefined;
      }),
      notify,
      custom,
    },
  };
  const read = vi.fn(() => {
    const value = options.snapshot ?? snapshot();
    if (options.showWorkflowStatus) value.showWorkflowStatus = options.showWorkflowStatus;
    return value;
  });
  const readForgeStatus = vi.fn(() => ({ ledger: "ok", counts: { agents: 0 } }));
  const readWorkflowStates = vi.fn(options.readWorkflowStates ?? (() => ({ ok: true as const, value: [] as WorkflowState[] })));
  const snap = options.snapshot ?? snapshot();
  const overview = {
    read,
    isCurrent: options.isCurrent ?? ((c: unknown) => (c as any).sessionManager.getSessionId() === snap.sessionId && snap.fence === "f1"),
    readWorkflowStates,
    ...(options.showWorkflowStatus ? { showWorkflowStatus: options.showWorkflowStatus } : {}),
  };
  const manager = {
    listAgents: vi.fn(() => []),
    getRecord: vi.fn(() => undefined),
  };
  const scheduler = {
    isActive: vi.fn(() => true),
    list: vi.fn(() => []),
    getStoreLoadStatus: vi.fn(() => ({ readable: true })),
  };
  const settingsGetters = {
    getDefaultMaxTurns: () => undefined,
    getGraceTurns: () => 5,
    getMaxEndHookRevisions: () => 0,
    getDefaultJoinMode: () => "smart",
    isSchedulingEnabled: () => true,
    isComputerUseEnabled: () => false,
  };
  const settingsSetters = {
    setDefaultMaxTurns: vi.fn(),
    setGraceTurns: vi.fn(),
    setMaxEndHookRevisions: vi.fn(),
    setDefaultJoinMode: vi.fn(),
    setSchedulingEnabled: vi.fn(),
    setComputerUseEnabled: vi.fn(),
  };
  const pi: any = {
    registerCommand: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
  };
  const onAgentTopWidgetToggle = vi.fn();
  const deps: AgentsMenuDeps = {
    pi,
    manager: manager as any,
    scheduler: scheduler as any,
    agentActivity: new Map(),
    swarmJoin: null,
    settingsGetters: settingsGetters as any,
    settingsSetters: settingsSetters as any,
    onAgentTopWidgetToggle,
    overview: overview as any,
  };
  // Avoid unused snapshot-initializer duplication; tests may supply readForgeStatus.
  const initial = options.snapshot;
  if (initial) initial.readForgeStatus = initial.readForgeStatus ?? readForgeStatus;
  else (read as any).mockReturnValue({
    ...snapshot(),
    readForgeStatus,
    ...(options.showWorkflowStatus ? { showWorkflowStatus: options.showWorkflowStatus } : {}),
  });
  return {
    ctx,
    deps,
    selects,
    editors,
    notify,
    custom,
    read,
    readForgeStatus,
    readWorkflowStates,
    manager,
    scheduler,
    settingsSetters,
    pi,
    onAgentTopWidgetToggle,
    session,
    answers,
  };
}

beforeEach(() => {
  resetLanguage();
  vi.clearAllMocks();
  vi.mocked(isFreeModelsOnly).mockReturnValue(false);
  vi.mocked(isShowAgentTopWidget).mockReturnValue(false);
  vi.mocked(reloadRoleRegistry).mockResolvedValue({ status: "reloaded" } as any);
});

describe("/agents lightweight overview navigation", () => {
  it("exposes foreground ownership only while the menu is active and clears it after errors", async () => {
    const h = makeHarness({ answers: [undefined] });
    let busyDuringSelect = false;
    h.ctx.ui.select.mockImplementationOnce(async () => {
      busyDuringSelect = isAgentsMenuBusy();
      return undefined;
    });

    expect(isAgentsMenuBusy()).toBe(false);
    await showAgentsMenu(h.ctx, h.deps);
    expect(busyDuringSelect).toBe(true);
    expect(isAgentsMenuBusy()).toBe(false);

    h.ctx.ui.select.mockRejectedValueOnce(new Error("select failed"));
    await expect(showAgentsMenu(h.ctx, h.deps)).rejects.toThrow("select failed");
    expect(isAgentsMenuBusy()).toBe(false);
  });

  it("routes all five status rows through the shared workflow status callback", async () => {
    const showWorkflowStatus = vi.fn(async (_ctx, _kind, alive) => { expect(alive?.()).toBe(true); });
    const h = makeHarness({
      answers: [
        LABELS[2],
        "Plan status",
        "Goal status",
        "Crew status",
        "Swarm status",
        "Dynamic status",
        "Back",
        undefined,
      ],
      showWorkflowStatus,
    });

    await showAgentsMenu(h.ctx, h.deps);

    expect(showWorkflowStatus.mock.calls.map(call => call[1])).toEqual(["plan", "goal", "crew", "swarm", "dynamic"]);
    expect(showWorkflowStatus.mock.calls.every(call => call[0] === h.ctx)).toBe(true);
    expect(h.readWorkflowStates).not.toHaveBeenCalled();
    expect(h.editors).toHaveLength(0);
  });

  it("keeps the legacy read-only Dynamic page when no shared status callback is supplied", async () => {
    const dynamicSnapshot = snapshot({ readDynamicRoots: () => [{ runId: "d1", status: "ready" }] as any });
    const h = makeHarness({
      snapshot: dynamicSnapshot,
      answers: [LABELS[2], "Dynamic status", "Back", "Back", undefined],
    });

    await showAgentsMenu(h.ctx, h.deps);

    expect(h.editors).toHaveLength(1);
    expect(h.editors[0].title).toBe("Dynamic runs (read-only)");
    expect(h.editors[0].text).toContain('"runId": "d1"');
  });

  it("updates the workflow usage page for status-first Crew, Swarm, and Dynamic commands", async () => {
    const h = makeHarness({ answers: [LABELS[2], "Original command usage", "Back", undefined] });
    await showAgentsMenu(h.ctx, h.deps);

    const guide = h.editors.find(entry => entry.title === "Workflow command usage")?.text;
    expect(guide).toContain("/plan draft <request>");
    expect(guide).toContain("/goal new <request>");
    expect(guide).toContain("/crew                         status; /crew <request> prepare");
    expect(guide).toContain("/swarm                        status; /swarm <request> prepare");
    expect(guide).toContain("/dynamic                      status; /dynamic <request> prepare");
    expect(guide).not.toContain("/crew list | /crew show");
  });

  it("shows one plain select, returns to one refreshed overview from a category, and cancels cleanly", async () => {
    const h = makeHarness({ answers: [LABELS[0], "Back", undefined] });
    await showAgentsMenu(h.ctx, h.deps);

    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.selects).toHaveLength(3);
    const first = h.selects[0];
    expect(first.title.split("\n")).toHaveLength(3);
    expect(first.options).toEqual(LABELS);
    expect(first.title).toContain("Pi Forge · project");
    expect(first.options.every(option => !/\u001b|\r|\n/.test(option))).toBe(true);
    // Category page uses a standard select too; no custom terminal component.
    expect(h.selects[1].title).toContain("Runs");
    expect(h.selects[1].options).toContain("Back");
    expect(h.selects[2].options).toEqual(LABELS);
    expect(h.custom).not.toHaveBeenCalled();
    expect(reloadRoleRegistry).not.toHaveBeenCalled();
    expect(h.readWorkflowStates).not.toHaveBeenCalled();
    expect(h.readForgeStatus).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.ctx.ui.select).toHaveBeenCalledTimes(3);
  });

  it("ignores unknown/stale responses, exits on cancellation, and never guesses an action", async () => {
    const unknown = makeHarness({ answers: ["forged option", "Runs"] });
    await showAgentsMenu(unknown.ctx, unknown.deps);
    expect(unknown.selects).toHaveLength(1);
    expect(showRunningAgents).not.toHaveBeenCalled();

    const cancelled = makeHarness({ answers: [undefined] });
    await showAgentsMenu(cancelled.ctx, cancelled.deps);
    expect(cancelled.selects).toHaveLength(1);
    expect(cancelled.read).toHaveBeenCalledTimes(1);

    const changed = makeHarness({ answers: [LABELS[0]] });
    changed.ctx.ui.select.mockImplementationOnce(async (title: string, options: string[]) => {
      changed.selects.push({ title, options });
      changed.session.id = "s2";
      return LABELS[0];
    });
    await showAgentsMenu(changed.ctx, changed.deps);
    expect(changed.selects).toHaveLength(1);
    expect(showRunningAgents).not.toHaveBeenCalled();
  });

  it("exits without rendering or waiting when the host has no standard select", async () => {
    for (const mode of ["print", "json"] as const) {
      const h = makeHarness({ mode });
      await showAgentsMenu(h.ctx, h.deps);
      expect(h.ctx.ui.select).not.toHaveBeenCalled();
      expect(h.custom).not.toHaveBeenCalled();
      expect(h.notify).toHaveBeenCalledWith(expect.stringContaining("Interactive selection is required"), "info");
    }
    const noSelect = makeHarness();
    delete noSelect.ctx.ui.select;
    await showAgentsMenu(noSelect.ctx, noSelect.deps);
    expect(noSelect.custom).not.toHaveBeenCalled();
    expect(noSelect.read).not.toHaveBeenCalled();
  });

  it("routes runs, roles, and agent-system generation only after explicit selection and keeps return behavior", async () => {
    const runs = makeHarness({ answers: [LABELS[0], "Running & queued list", "Back", undefined] });
    await showAgentsMenu(runs.ctx, runs.deps);
    expect(showRunningAgents).toHaveBeenCalledTimes(1);
    expect(showRunningAgents).toHaveBeenCalledWith(runs.ctx, runs.manager, expect.any(Map));

    const roles = makeHarness({ answers: [LABELS[1], "Role Pool (view, edit, create)", "Back", undefined] });
    await showAgentsMenu(roles.ctx, roles.deps);
    expect(reloadRoleRegistry).toHaveBeenCalledTimes(1);
    expect(showAllAgentsList).toHaveBeenCalledTimes(1);
    expect(showAllAgentsList).toHaveBeenCalledWith(roles.ctx, roles.ctx.modelRegistry);
    expect(roles.selects[1].options).toEqual(["Role Pool (view, edit, create)", "Generate agent system…", "Back"]);
    expect(roles.custom).not.toHaveBeenCalled();

    const create = makeHarness({ answers: [LABELS[1], "Generate agent system…"] });
    await showAgentsMenu(create.ctx, create.deps);
    expect(showCreateWizard).toHaveBeenCalledTimes(1);
    // Native TUI wizard owns its flow; the outer menu must not re-open over it.
    expect(create.selects.filter(entry => entry.options.includes("Generate agent system…"))).toHaveLength(1);
    expect(create.selects).toHaveLength(2);
  });

  it("reads full workflow detail only after a workflow row is selected and re-reads after object choice", async () => {
    const planStates = [workflow("one", { plan: "status: draft" as any }), workflow("two", { plan: "status: draft" as any })];
    const h = makeHarness({
      answers: [LABELS[2], "Plan status", "Back", undefined],
      readWorkflowStates: () => ({ ok: true, value: planStates }),
    });
    await showAgentsMenu(h.ctx, h.deps);
    expect(h.readWorkflowStates).toHaveBeenCalledTimes(1);
    // Two objects require an explicit object select; since the test did not
    // answer it, the workflow page returns to its category select ("返回" was
    // consumed by the object select). No panel is rendered without a choice.
    const workflowMenu = h.selects.find(entry => entry.title.startsWith("Workflows\n"));
    expect(workflowMenu?.options).toContain("Plan status");
    expect(vi.mocked(renderWorkflowPanel)).not.toHaveBeenCalled();

    vi.mocked(renderWorkflowPanel).mockClear();
    const selected = makeHarness({
      answers: [LABELS[2], "Plan status", "two · solo · active · #two", "Back", undefined],
      readWorkflowStates: () => ({ ok: true, value: planStates }),
    });
    // The second read after selection returns fresh content for the same object.
    vi.mocked(selected.readWorkflowStates).mockImplementationOnce((() => ({ ok: true, value: planStates })) as any);
    await showAgentsMenu(selected.ctx, selected.deps);
    expect(selected.readWorkflowStates).toHaveBeenCalledTimes(2);
    expect(vi.mocked(renderWorkflowPanel)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(renderWorkflowPanel).mock.calls[0][0].object).toBe("two");
    expect(selected.editors.at(-1)?.title).toContain("plan — two");
    expect(selected.editors.at(-1)?.text).toContain("panel:two");

    const empty = makeHarness({ answers: [LABELS[2], "Goal status", "Back", undefined] });
    await showAgentsMenu(empty.ctx, empty.deps);
    expect(empty.readWorkflowStates).toHaveBeenCalledTimes(1);
    expect(empty.notify).toHaveBeenCalledWith(expect.stringContaining("No goal objects in this session."), "info");
  });

  it("explains the environment override without enabling schedules", async () => {
    const h = makeHarness({ answers: [LABELS[3], "Schedules", "Back", undefined] });
    h.deps.settingsGetters.isSchedulingEnabled = () => false;
    vi.mocked(isSchedulingBlocked).mockReturnValueOnce(true);
    await showAgentsMenu(h.ctx, h.deps);
    expect(h.notify).toHaveBeenCalledWith(expect.stringContaining("PI_FORGE_SCHEDULE_ENABLED=0"), "info");
    expect(showSchedulesMenu).not.toHaveBeenCalled();
    expect(h.settingsSetters.setSchedulingEnabled).not.toHaveBeenCalled();
  });

  it("routes settings, diagnostics, health criteria and Forge read-only status without side effects", async () => {
    const settings = makeHarness({ answers: [LABELS[3], "Settings", "Schedules", "Back", undefined] });
    settings.scheduler.isActive.mockReturnValue(false);
    await showAgentsMenu(settings.ctx, settings.deps);
    expect(showSettings).toHaveBeenCalledTimes(1);
    const settingsOptions = vi.mocked(showSettings).mock.calls[0][6] as { isAlive?: () => boolean };
    expect(settingsOptions).toEqual({ isAlive: expect.any(Function) });
    expect(settingsOptions.isAlive?.()).toBe(true);
    settings.session.id = "session-other";
    expect(settingsOptions.isAlive?.()).toBe(false);
    expect(settings.notify).toHaveBeenCalledWith(expect.stringContaining("The scheduler is not active or not bound to this session"), "warning");
    expect(showSchedulesMenu).not.toHaveBeenCalled();
    expect(settings.settingsSetters.setSchedulingEnabled).not.toHaveBeenCalled();

    const diagnostics = makeHarness({
      answers: [LABELS[4], "Health check report", "Lightweight health criteria", "Forge status (read-only)", "Back", undefined],
    });
    await showAgentsMenu(diagnostics.ctx, diagnostics.deps);
    expect(showHealth).toHaveBeenCalledTimes(1);
    expect(vi.mocked(showHealth).mock.calls[0]?.[1]).toMatchObject({
      pi: diagnostics.pi,
      manager: diagnostics.manager,
      scheduler: diagnostics.scheduler,
      swarmJoin: null,
      getters: diagnostics.deps.settingsGetters,
    });
    expect(diagnostics.editors.map(entry => entry.title)).toEqual(
      expect.arrayContaining(["Lightweight health criteria", "Forge status (read-only)"]),
    );
    const criteria = diagnostics.editors.find(entry => entry.title === "Lightweight health criteria");
    expect(criteria?.text).not.toMatch(/完整健康检查\s*是|Full health/);
    expect(diagnostics.readForgeStatus).toHaveBeenCalledTimes(1);
    expect(diagnostics.readWorkflowStates).not.toHaveBeenCalled();
    expect(diagnostics.read).toHaveBeenCalledTimes(2);
  });

  it("toggles the top widget only on explicit choice and keeps RPC capability wording", async () => {
    const cancel = makeHarness({ answers: [LABELS[5], "Back", undefined] });
    await showAgentsMenu(cancel.ctx, cancel.deps);
    expect(setShowAgentTopWidget).not.toHaveBeenCalled();
    expect(cancel.onAgentTopWidgetToggle).not.toHaveBeenCalled();
    expect(notifyApplied).not.toHaveBeenCalled();
    expect(cancel.selects[1].title).toContain("Top widget: off");
    expect(cancel.selects[1].options).toEqual(["Enable top widget", "Back"]);

    const toggle = makeHarness({ answers: [LABELS[5], "Enable top widget", undefined] });
    await showAgentsMenu(toggle.ctx, toggle.deps);
    expect(setShowAgentTopWidget).toHaveBeenCalledTimes(1);
    expect(setShowAgentTopWidget).toHaveBeenCalledWith(true);
    expect(toggle.onAgentTopWidgetToggle).toHaveBeenCalledTimes(1);
    expect(notifyApplied).toHaveBeenCalledTimes(1);
    expect(notifyApplied.mock.calls[0][4]).toContain("Agent top widget enabled");

    vi.mocked(isShowAgentTopWidget).mockReturnValue(true);
    const rpc = makeHarness({ mode: "rpc", answers: [LABELS[5], "Disable top widget", undefined] });
    await showAgentsMenu(rpc.ctx, rpc.deps);
    expect(rpc.selects[1].title).toContain("This rpc host does not render terminal widgets");
    expect(setShowAgentTopWidget).toHaveBeenLastCalledWith(false);
    expect(notifyApplied.mock.calls.at(-1)?.[4]).toContain("does not render terminal widgets");
    expect(rpc.custom).not.toHaveBeenCalled();
  });

  it("keeps RPC overview a single standard select of six original values", async () => {
    const h = makeHarness({ mode: "rpc", answers: [undefined] });
    await showAgentsMenu(h.ctx, h.deps);
    expect(h.ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(h.selects[0].options).toEqual(["Runs", "Roles", "Workflows", "Settings & schedules", "Health & diagnostics", "Top widget"]);
    expect(h.custom).not.toHaveBeenCalled();
  });

  it("catches source read failure and keeps the menu usable with unknown summaries", async () => {
    const h = makeHarness();
    h.read.mockImplementation(() => { throw new Error("source exploded"); });
    await showAgentsMenu(h.ctx, h.deps);
    expect(h.selects).toHaveLength(1);
    expect(h.selects[0].title).toContain("Subagents unknown");
    expect(h.selects[0].title).toContain("Workflows unknown");
    expect(h.selects[0].title).toContain("Schedule unknown");
    expect(h.selects[0].title).toContain("Health unknown");
    expect(h.selects[0].options).toEqual(LABELS);
    expect(h.ctx.ui.select).toHaveBeenCalledTimes(1);
  });

  it("refreshes the same /agents parent menu after a language switch inside Settings without stale labels", async () => {
    vi.mocked(showSettings).mockImplementationOnce(async () => {
      setLanguage("zh");
    });
    const h = makeHarness({
      answers: [
        "Settings & schedules",
        "Settings",
        "返回",
        "角色",
        "返回",
        undefined,
      ],
    });

    await showAgentsMenu(h.ctx, h.deps);

    expect(h.selects).toHaveLength(6);
    expect(h.selects[0].options).toEqual([
      "Runs",
      "Roles",
      "Workflows",
      "Settings & schedules",
      "Health & diagnostics",
      "Top widget",
    ]);
    expect(h.selects[1].title).toBe("Settings & schedules");
    expect(h.selects[1].options).toEqual(["Settings", "Schedules", "Back"]);
    expect(h.selects[2].title).toBe("设置与定时任务");
    expect(h.selects[2].options).toEqual(["设置", "定时任务", "返回"]);
    expect(h.selects[3].title).toContain("Pi Forge · project");
    expect(h.selects[3].options).toEqual(["运行管理", "角色", "工作流", "设置与定时任务", "健康检查与诊断", "顶部统计栏"]);
    expect(h.selects[4].title).toContain("角色\n角色池与生成代理系统");
    expect(h.selects[4].options).toEqual(["角色池（查看、编辑、新建）", "生成代理系统（AI）", "返回"]);
    expect(h.selects[5].title).toContain("Pi Forge · project");
    expect(h.selects[5].options).toEqual(["运行管理", "角色", "工作流", "设置与定时任务", "健康检查与诊断", "顶部统计栏"]);
    expect(h.custom).not.toHaveBeenCalled();
    resetLanguage();
  });

  it("uses Chinese labels and action dispatch when language is Chinese", async () => {
    setLanguage("zh");
    try {
      const labels = overviewActions().map(action => action.label);
      expect(labels).toEqual(["运行管理", "角色", "工作流", "设置与定时任务", "健康检查与诊断", "顶部统计栏"]);
      const h = makeHarness({ answers: [labels[1], "角色池（查看、编辑、新建）", "返回", undefined] });
      await showAgentsMenu(h.ctx, h.deps);
      expect(h.selects[0].options).toEqual(labels);
      expect(h.selects[0].title).toContain("Pi Forge · project");
      expect(h.selects[1].title).toContain("角色\n角色池与生成代理系统");
      expect(h.selects[1].options).toEqual(["角色池（查看、编辑、新建）", "生成代理系统（AI）", "返回"]);
      expect(showAllAgentsList).toHaveBeenCalledTimes(1);
      expect(reloadRoleRegistry).toHaveBeenCalledTimes(1);
    } finally {
      resetLanguage();
    }
  });
});
