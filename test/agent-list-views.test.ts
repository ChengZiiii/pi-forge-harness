import { describe, expect, it, vi } from "vitest";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  writeRole,
} from "./role-test-helpers.js";

const host = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAgentDir: () => host.agentDir };
});
vi.mock("../src/ui/agent-viewer.js", () => ({
  viewAgentConversation: vi.fn(async () => {}),
}));

const { viewAgentConversation } = await import("../src/ui/agent-viewer.js");
const { showAllAgentsList, showRunningAgents, findAgentFileCopies } = await import(
  "../src/ui/agent-list-views.js"
);

const lockDraft = (roleName: string, description: string) =>
  `---\ndescription: ${description}\ntools: read\n---\n\n${roleName} body\n`;

describe("showAllAgentsList (unified Role Pool)", () => {
  it("lists project, global and built-in rows in one pool and backs out without writes", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      writeRole(t.env, "project", "alpha", lockDraft("alpha", "project alpha"));
      writeRole(t.env, "global", "beta", lockDraft("beta", "global beta"));
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", (title: string, options: string[]) => {
        expect(title).toMatch(/^Role Pool \(\d+\)$/);
        expect(options).toContain("alpha [Project · active] — project alpha");
        expect(options).toContain("beta [Global · active] — global beta");
        expect(options.some((option) => /^Explore \[Built-in · /.test(option))).toBe(true);
        return undefined;
      });
      await showAllAgentsList(ctx as any);
      expect(ctx._calls.select.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });

  it("opens the selected Role target and returns to the refreshed pool", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      writeRole(t.env, "project", "alpha", lockDraft("alpha", "project alpha"));
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        (_title: string, options: string[]) => options.find((option) => option.startsWith("alpha ")),
        (title: string, options: string[]) => {
          expect(title).toContain("Role configuration — alpha");
          expect(options).toContain("Identity · Description: project alpha");
          return "Back";
        },
        undefined,
      );
      await showAllAgentsList(ctx as any);
      expect(ctx._calls.select.length).toBe(3);
    } finally {
      t.cleanup();
    }
  });

  it("finds both file copies through the host environment and never treats builtins as copies", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      const projectPath = writeRole(t.env, "project", "alpha", lockDraft("alpha", "p"));
      const globalPath = writeRole(t.env, "global", "alpha", lockDraft("alpha", "g"));
      const copies = findAgentFileCopies("alpha", t.env);
      expect(copies.map((copy) => copy.path).sort()).toEqual([projectPath, globalPath].sort());
      expect(findAgentFileCopies("Explore", t.env)).toEqual([]);
      expect(findAgentFileCopies("../escape", t.env)).toEqual([]);
    } finally {
      t.cleanup();
    }
  });
});

describe("showRunningAgents", () => {
  it("notifies when no agents are running", async () => {
    const ctx = { ui: { select: vi.fn(), notify: vi.fn() } };
    const manager = { listAgents: vi.fn(() => []) };
    await showRunningAgents(ctx as any, manager as any, new Map());
    expect(ctx.ui.notify).toHaveBeenCalledWith("No agents.", "info");
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("lists running agents and re-opens the list after viewing a conversation", async () => {
    const agents = [
      {
        id: "a1",
        type: "Explore",
        description: "Searching",
        status: "running",
        toolUses: 3,
        startedAt: Date.now() - 5000,
        completedAt: undefined,
      },
      {
        id: "a2",
        type: "Plan",
        description: "Thinking",
        status: "running",
        toolUses: 0,
        startedAt: Date.now() - 2000,
        completedAt: undefined,
      },
    ];
    const select = vi
      .fn()
      .mockImplementationOnce(async (_title: string, options: string[]) => options[0])
      .mockImplementationOnce(async () => undefined);
    const ctx = { mode: "tui", ui: { select, notify: vi.fn(), custom: vi.fn() } };
    const manager = { listAgents: vi.fn(() => agents) };
    (viewAgentConversation as any).mockClear();
    await showRunningAgents(ctx as any, manager as any, new Map());
    expect(select.mock.calls[0]?.[0]).toBe("Running agents");
    expect(select.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Searching"),
        expect.stringContaining("Thinking"),
        expect.stringContaining("3 tools"),
      ]),
    );
    expect(viewAgentConversation).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("handles cancelled selection without opening a conversation", async () => {
    const ctx = { ui: { select: vi.fn(async () => undefined), notify: vi.fn() } };
    const agents = [
      { id: "a1", type: "Explore", description: "Testing", status: "completed", toolUses: 1, startedAt: 0, completedAt: undefined },
    ];
    const manager = { listAgents: vi.fn(() => agents) };
    (viewAgentConversation as any).mockClear();
    await showRunningAgents(ctx as any, manager as any, new Map());
    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(viewAgentConversation).not.toHaveBeenCalled();
  });
});
