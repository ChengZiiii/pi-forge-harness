import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DASHBOARD_KEYBINDINGS } from "../src/ui/dashboard-keybindings.js";
import { DEFAULT_FOOTER_STATUS_CONFIG } from "../src/ui/footer-status-config.js";

// Mock node:fs
vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => false),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

// Mock node:path
vi.mock("node:path", () => ({
  join: vi.fn((...parts: string[]) => parts.join("/")),
}));

// Mock logger
vi.mock("../src/logger.js", () => ({
  logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

// Mock agent-registry
vi.mock("../src/agent-registry.js", () => ({
  reloadCustomAgents: vi.fn(async () => {}),
  getFooterStatusConfig: () => DEFAULT_FOOTER_STATUS_CONFIG,
  getDashboardKeybindings: () => DEFAULT_DASHBOARD_KEYBINDINGS,
}));

// Mock agent-types
vi.mock("../src/agent-types.js", () => ({
  BUILTIN_TOOL_NAMES: ["read", "bash", "edit", "write", "grep", "find", "ls"],
}));

// Mock agent-file-helpers
vi.mock("./agent-file-helpers.js", () => ({
  personalAgentsDir: vi.fn(() => "/home/user/.pi/agents"),
  projectAgentsDir: vi.fn(() => "/project/.pi/agents"),
}));

// Mock only the host skill-discovery seam of the SDK: the wizard's Skills step
// must not depend on the real ~/.pi/skills contents (machine-state drift).
// parseFrontmatter stays real so validateRoleContent keeps exercising it.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    getAgentDir: () => "/home/user/.pi",
    loadSkillsFromDir: () => ({ skills: [] }),
  };
});

const { showCreateWizard, showManualWizard, showGenerateWizard } = await import("../src/ui/agent-wizards.js");

function makeCtx(overrides: Partial<{
  selectChoices: string[];
  inputValues: string[];
  confirmValue: boolean;
  modelRegistry: { getAvailable: () => any[]; find: (provider: string, id: string) => any };
}> = {}): ExtensionCommandContext {
  let selectIdx = 0;
  let inputIdx = 0;

  return {
    modelRegistry: overrides.modelRegistry,
    ui: {
      select: vi.fn(async (_title: string, _options: string[]) => {
        const val = overrides.selectChoices?.[selectIdx++];
        if (val === undefined) return undefined;
        return val;
      }),
      input: vi.fn(async (_prompt: string, _default?: string) => {
        return overrides.inputValues?.[inputIdx++] ?? undefined;
      }),
      editor: vi.fn(async (_title: string, _content: string) => {
        return overrides.inputValues?.[inputIdx++] ?? undefined;
      }),
      confirm: vi.fn(async (_title: string, _message: string) => {
        return overrides.confirmValue ?? true;
      }),
      notify: vi.fn(),
    },
  } as ExtensionCommandContext;
}

describe("showManualWizard", () => {
  it("cancels when name is empty", async () => {
    const ctx = makeCtx({ inputValues: [] });
    await showManualWizard(ctx, "/test/dir");
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("cancels when description is empty", async () => {
    const ctx = makeCtx({ inputValues: ["agent1"] });
    await showManualWizard(ctx, "/test/dir");
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("cancels when tool choice is cancelled", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "My agent"],
      selectChoices: [undefined],
    });
    await showManualWizard(ctx, "/test/dir");
    expect(ctx.ui.select).toHaveBeenCalled();
    // Should have called select but not written a file
  });

  // New wizard sequence (stage 7): name → description → Tools select →
  // Model input/select → Thinking select → Skills select → prompt editor →
  // Preview select. These tests drive it without a modelRegistry, so the
  // Model step is the free-text input ("" = inherit).
  it("writes file with 'all' tools", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "My agent", "", "System prompt here"],
      selectChoices: ["all (...)", "inherit", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("description: My agent"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("writes file with 'none' tools", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Read-only agent", "", ""],
      selectChoices: ["none", "inherit", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("tools: none"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("writes file with 'read-only' tools", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Read-only agent", "", ""],
      selectChoices: ["read-only (...)", "inherit", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("tools: read, grep, find, ls"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("handles custom tools via the toggle loop", async () => {
    // Custom tools is now a checkbox toggle loop (read → write → bash → Done);
    // the written line lists the picked tools in canonical sorted order.
    const ctx = makeCtx({
      inputValues: ["agent1", "Custom agent", "", "# My System Prompt"],
      selectChoices: ["custom...", "read", "write", "bash", "Done (3 selected)", "inherit", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("tools: bash, read, write"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("adds model line when a provider/modelId is typed", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent", "anthropic/claude-haiku-4-5-20251001", "", ""],
      selectChoices: ["all (...)", "inherit", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("model: anthropic/claude-haiku-4-5-20251001"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("adds thinking line when xhigh chosen", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent", "", "", ""],
      selectChoices: ["all (...)", "xhigh", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("thinking: xhigh"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("adds thinking line when max chosen", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent", "", "", ""],
      selectChoices: ["all (...)", "max", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("thinking: max"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("adds thinking line when non-inherit chosen", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent", "", "", ""],
      selectChoices: ["all (...)", "high", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("thinking: high"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("adds skills: false when 'none (no skills)' chosen", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent", "", "", ""],
      selectChoices: ["all (...)", "inherit", "none (no skills)", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");

    const { writeFileSync } = await import("node:fs");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("skills: false"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("saves from preview; cancel writes nothing", async () => {
    const { writeFileSync } = await import("node:fs");
    // The fs mock accumulates across tests in this file; clear before the
    // negative assertion so only this wizard's calls are visible.
    vi.mocked(writeFileSync).mockClear();

    // Cancel branch of the new preview step (zero writes).
    const cancelled = makeCtx({
      inputValues: ["agent1", "Agent", "", ""],
      selectChoices: ["all (...)", "inherit", "inherit all", "Cancel (zero writes)"],
    });
    await showManualWizard(cancelled, "/test/dir");
    expect(writeFileSync).not.toHaveBeenCalled();

    // Save branch persists exactly the wizard-rendered frontmatter.
    vi.mocked(writeFileSync).mockClear();
    const saved = makeCtx({
      inputValues: ["agent1", "Agent", "", ""],
      selectChoices: ["all (...)", "inherit", "inherit all", "Save"],
    });
    await showManualWizard(saved, "/test/dir");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("prompt_mode: replace"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("rejects unsupported thinking off when the model's map has off: null", async () => {
    const { writeFileSync } = await import("node:fs");
    vi.mocked(writeFileSync).mockClear();
    const model = {
      provider: "magpie",
      id: "group/flash",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max", xhigh: null },
    };
    const ctx = makeCtx({
      modelRegistry: { getAvailable: () => [model], find: (p: string, i: string) => (p === "magpie" && i === "group/flash" ? model : undefined) },
      inputValues: ["agent1", "Agent"],
      selectChoices: ["all (...)", "magpie", "group/flash", "off (unsupported by magpie/group/flash)"],
    });
    await showManualWizard(ctx, "/test/dir");
    const thinkingCall = vi.mocked(ctx.ui.select).mock.calls.find(([title]) => /Thinking level/.test(title as string));
    expect(thinkingCall?.[1]).toContain("off (unsupported by magpie/group/flash)");
    expect(thinkingCall?.[1]).not.toContain("off");
    expect(thinkingCall?.[1]).toContain("low");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/Thinking level off is not supported by magpie\/group\/flash/), "warning");
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("saves a supported reasoning level for a model whose off is null", async () => {
    const { writeFileSync } = await import("node:fs");
    vi.mocked(writeFileSync).mockClear();
    const model = {
      provider: "magpie",
      id: "group/flash",
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", max: "max", xhigh: null },
    };
    const ctx = makeCtx({
      modelRegistry: { getAvailable: () => [model], find: (p: string, i: string) => (p === "magpie" && i === "group/flash" ? model : undefined) },
      inputValues: ["agent1", "Agent", "", "Prompt"],
      selectChoices: ["all (...)", "magpie", "group/flash", "low", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("thinking: low"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("offers plain off only when the model maps off to a real level", async () => {
    const { writeFileSync } = await import("node:fs");
    vi.mocked(writeFileSync).mockClear();
    const model = {
      provider: "cpa",
      id: "gpt-off",
      reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", max: null, xhigh: null },
    };
    const ctx = makeCtx({
      modelRegistry: { getAvailable: () => [model], find: (p: string, i: string) => (p === "cpa" && i === "gpt-off" ? model : undefined) },
      inputValues: ["agent1", "Agent", "", "Prompt"],
      selectChoices: ["all (...)", "cpa", "gpt-off", "off", "inherit all", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");
    const thinkingCall = vi.mocked(ctx.ui.select).mock.calls.find(([title]) => /Thinking level/.test(title as string));
    expect(thinkingCall?.[1]).toContain("off");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("thinking: off"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("shows the preview content and Edit again reopens the prompt editor", async () => {
    const { writeFileSync } = await import("node:fs");
    vi.mocked(writeFileSync).mockClear();
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent", "", "first prompt", "edited prompt"],
      selectChoices: ["all (...)", "inherit", "inherit all", "Edit again", "Save"],
    });
    await showManualWizard(ctx, "/test/dir");
    const previewTitles = vi.mocked(ctx.ui.select).mock.calls
      .map(([title]) => title as string)
      .filter(title => /Preview — confirm before save/.test(title));
    expect(previewTitles).toHaveLength(2);
    expect(previewTitles[0]).toContain("Path: /test/dir/agent1.md");
    expect(previewTitles[0]).toContain("description: Agent");
    expect(previewTitles[0]).toContain("first prompt");
    expect(previewTitles[1]).toContain("edited prompt");
    expect(ctx.ui.editor).toHaveBeenNthCalledWith(2, "System prompt", "first prompt");
    expect(writeFileSync).toHaveBeenCalledWith(
      "/test/dir/agent1.md",
      expect.stringContaining("edited prompt"),
      { encoding: "utf-8", flag: "wx" },
    );
  });

  it("cancels when model selection is cancelled", async () => {
    const ctx = makeCtx({
      inputValues: ["agent1", "Agent"],
      selectChoices: ["all (...)", undefined],
    });
    await showManualWizard(ctx, "/test/dir");
    // Should stop early — just verify wizard flow didn't crash
    expect(ctx.ui.select).toHaveBeenCalled();
  });
});

describe("showCreateWizard", () => {
  it("cancels when location is cancelled", async () => {
    const ctx = makeCtx({ selectChoices: [undefined] });
    const pi = {} as any;
    const manager = {} as any;
    await showCreateWizard(ctx, pi, manager);
    expect(ctx.ui.select).toHaveBeenCalled();
  });
});


describe("showGenerateWizard blueprint repair safety", () => {
  it("reports an explicit warning when unsafe resume is refused", async () => {
    const ctx = makeCtx({
      selectChoices: [
        "Single specialist agent",
        "Safe least-privilege defaults",
        "Do not create skills",
        "On demand only",
      ],
      inputValues: ["Build a small specialist", "my-specialist"],
    });
    const manager = {
      spawnAndWait: vi.fn(async () => ({ id: "arch-1", status: "completed", result: "not valid json" })),
      resume: vi.fn(async () => { throw new Error("Cannot safely resume: previous child transcript is unavailable"); }),
    } as any;
    await showGenerateWizard(ctx, "/project/.pi/agents", {} as any, manager);
    expect(manager.resume).toHaveBeenCalledTimes(1);
    const warnings = (ctx.ui.notify as any).mock.calls.filter((call: any[]) => call[1] === "warning").map((call: any[]) => call[0]);
    expect(warnings.some((text: string) => text.includes("Claude session could not be safely resumed: Cannot safely resume: previous child transcript is unavailable"))).toBe(true);
  });
});
