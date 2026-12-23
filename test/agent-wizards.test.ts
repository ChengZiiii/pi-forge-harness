import { describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_OPTION,
} from "../src/ui/role-config-ui.js";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import {
  createScriptedCtx,
  makeRegistry,
  makeRoleTestEnv,
  readRole,
  rolePath,
  writeRole,
} from "./role-test-helpers.js";

const host = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAgentDir: () => host.agentDir };
});

const { showCreateWizard, showManualWizard, showGenerateWizard } = await import(
  "../src/ui/agent-wizards.js"
);

function ctxFor(
  t: ReturnType<typeof makeRoleTestEnv>,
  trusted = true,
  registry?: ReturnType<typeof makeRegistry>,
) {
  host.agentDir = t.env.agentDir;
  const ctx = createScriptedCtx({ env: t.env, trusted, registry });
  let sessionId = "wizard-session";
  (ctx as any).sessionManager = { getSessionId: () => sessionId };
  (ctx as any)._changeSession = (next: string) => { sessionId = next; };
  return ctx;
}

function configPick(prefix: string) {
  return (title: string, options: string[]) => {
    if (!title.includes("Role configuration —")) {
      throw new Error(`Expected configuration page, got: ${title.split("\n")[0]}`);
    }
    const found = options.find((option) => option.startsWith(prefix));
    if (!found) throw new Error(`Missing config option '${prefix}' in: ${options.join(" | ")}`);
    return found;
  };
}

function pick(titlePart: string, prefix: string) {
  return (title: string, options: string[]) => {
    if (!title.includes(titlePart)) {
      throw new Error(`Expected dialog '${titlePart}', got: ${title.split("\n")[0]}`);
    }
    const found = options.find((option) => option.startsWith(prefix));
    if (!found) throw new Error(`Missing option '${prefix}' in: ${options.join(" | ")}`);
    return found;
  };
}

describe("showManualWizard (guided Role Configurator flow)", () => {
  it("cancels on an empty name with zero writes and no configuration page", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("input", undefined);
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      expect(ctx._calls.input.length).toBe(1);
      expect(ctx._calls.input[0]?.title).toMatch(/New role name/);
      expect(ctx._calls.select).toEqual([]);
      expect(existsSync(rolePath(t.env, "project", "agent1"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("returns from an empty description to the name step prefilled and cancels cleanly", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("input", "agent1", undefined, undefined);
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      expect(ctx._calls.input.length).toBe(3);
      expect(ctx._calls.input[2]?.prefill).toBe("agent1");
      expect(ctx._calls.select).toEqual([]);
      expect(existsSync(rolePath(t.env, "project", "agent1"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("re-prompts an invalid name and keeps zero writes on discard", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "bad name", "ok-name", "My agent");
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      expect(ctx._calls.input[1]?.prefill).toBe("bad name");
      expect(ctx._calls.input.map((call) => call.title)).toEqual([
        expect.stringContaining("New role name"),
        expect.stringContaining("New role name"),
        expect.stringContaining("Description"),
      ]);
      expect(ctx._calls.notify.some((n) => /ASCII|role name/i.test(n.message))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "ok-name"))).toBe(false);
      expect(existsSync(rolePath(t.env, "project", "bad name"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("saves default-tools role with description, prompt body and preview content", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.prompt),
        configPick(CONFIG_OPTION.preview),
        (title: string, options: string[]) => {
          expect(title).toContain("Preview — confirm before save");
          expect(title).toContain("description: My agent");
          expect(title).toContain("System prompt here");
          expect(title).toContain(t.env.projectAgentsDir);
          return options.find((option) => option.startsWith("Confirm"))!;
        },
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "agent1", "My agent");
      ctx.answer("editor", "System prompt here");
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      const path = rolePath(t.env, "project", "agent1");
      expect(existsSync(path)).toBe(true);
      const raw = readRole(path);
      const parsed = parseRoleDocument(raw);
      expect(parsed.valid).toBe(true);
      expect(parsed.data.description).toBe("My agent");
      expect(parsed.data.prompt_mode).toBe("replace");
      expect(parsed.data.tools).toBeUndefined();
      expect(raw).not.toContain("tools: all");
      expect(raw).toContain("System prompt here");
      expect(ctx._calls.editor[0]?.title).toContain("System prompt");
    } finally {
      t.cleanup();
    }
  });

  it("sets tools: none and a single selected tool through the tools picker", async () => {
    const t = makeRoleTestEnv();
    try {
      const noneCtx = ctxFor(t);
      noneCtx.answer(
        "select",
        configPick(CONFIG_OPTION.tools),
        pick("Permissions · Tools", "None"),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      noneCtx.answer("input", "none-role", "No tools");
      await showManualWizard(noneCtx as any, t.env.projectAgentsDir);
      const noneDoc = parseRoleDocument(readRole(rolePath(t.env, "project", "none-role")));
      expect(noneDoc.valid).toBe(true);
      expect(String(noneDoc.data.tools)).toBe("none");

      const readCtx = ctxFor(t);
      readCtx.answer(
        "select",
        configPick(CONFIG_OPTION.tools),
        pick("Permissions · Tools", "read"),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      readCtx.answer("input", "read-role", "Reads only");
      await showManualWizard(readCtx as any, t.env.projectAgentsDir);
      const readDoc = parseRoleDocument(readRole(rolePath(t.env, "project", "read-role")));
      expect(readDoc.valid).toBe(true);
      expect(String(readDoc.data.tools)).toBe("read");
    } finally {
      t.cleanup();
    }
  });

  it("edits prompt after preview Back and saves the edited draft", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Back to editor"),
        configPick(CONFIG_OPTION.prompt),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "agent1", "Agent");
      ctx.answer("editor", "edited prompt");
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      const previewCalls = ctx._calls.select.filter((call) =>
        call.title.includes("Preview — confirm before save"),
      );
      expect(previewCalls).toHaveLength(2);
      expect(previewCalls[0]?.title).toContain("description: Agent");
      expect(previewCalls[0]?.title).not.toContain("edited prompt");
      expect(previewCalls[1]?.title).toContain("edited prompt");
      expect(ctx._calls.editor[0]?.prefill).toBe("");
      const raw = readRole(rolePath(t.env, "project", "agent1"));
      expect(raw).toContain("edited prompt");
      expect(raw).not.toContain("first prompt");
    } finally {
      t.cleanup();
    }
  });

  it("sets a supported model and thinking level with capability labels", async () => {
    const t = makeRoleTestEnv();
    try {
      const model = {
        provider: "magpie",
        id: "group/flash",
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          max: null,
          xhigh: null,
        },
      };
      const registry = makeRegistry([model]);
      const ctx = ctxFor(t, true, registry);
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.model),
        pick("Model provider", "magpie"),
        (title: string, options: string[]) => {
          expect(title).toContain("Model — provider magpie");
          return options.find((option) => option.startsWith("magpie/group/flash —"))!;
        },
        configPick(CONFIG_OPTION.thinking),
        (title: string, options: string[]) => {
          expect(title).toMatch(/Thinking level — model magpie\/group\/flash \(available\)/);
          return options.find((option) => option.startsWith("low —"))!;
        },
        configPick(CONFIG_OPTION.prompt),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "agent1", "Agent");
      ctx.answer("editor", "Prompt text");
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      const doc = parseRoleDocument(readRole(rolePath(t.env, "project", "agent1")));
      expect(doc.valid).toBe(true);
      expect(doc.data.model).toBe("magpie/group/flash");
      expect(doc.data.thinking).toBe("low");
      expect(readRole(rolePath(t.env, "project", "agent1"))).toContain("Prompt text");
    } finally {
      t.cleanup();
    }
  });

  it("offers only host-supported thinking levels, ignores stale unsupported choices, and writes nothing on discard", async () => {
    const t = makeRoleTestEnv();
    try {
      const model = {
        provider: "magpie",
        id: "group/flash",
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          max: null,
          xhigh: null,
        },
      };
      const registry = makeRegistry([model]);
      const ctx = ctxFor(t, true, registry);
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.model),
        pick("Model provider", "magpie"),
        (title: string, options: string[]) => {
          expect(title).toContain("Model — provider magpie");
          return options.find((option) => option.startsWith("magpie/group/flash —"))!;
        },
        configPick(CONFIG_OPTION.thinking),
        (title: string, options: string[]) => {
          expect(title).toMatch(/Thinking level — model magpie\/group\/flash \(available\)/);
          expect(title).toContain("Supported by host: low, high");
          expect(options).toEqual([
            "inherit (parent reasoning) ✓",
            "low — supported",
            "high — supported",
          ]);
          // An old/forged unsupported option is not an action: the field returns
          // without changing the draft and the configurator remains open.
          return "off (disable reasoning) — unsupported";
        },
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "agent1", "Agent");
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      expect(ctx._calls.select.filter((entry) => entry.title.startsWith("Thinking level — model"))).toHaveLength(1);
      expect(existsSync(rolePath(t.env, "project", "agent1"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("refuses a project target when the project is untrusted and writes nothing", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t, false);
      await showManualWizard(ctx as any, t.env.projectAgentsDir);
      expect(ctx._calls.notify).toContainEqual({
        message: expect.stringContaining("Project is not trusted; cannot create a project role."),
        level: "warning",
      });
      expect(ctx._calls.input).toEqual([]);
      expect(ctx._calls.select).toEqual([]);
      expect(existsSync(rolePath(t.env, "project", "agent1"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("asks for scope when targetDir does not match a known role directory", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toContain("Create role — choose scope");
          expect(options).toEqual([
            "Project (.pi/agents/) — trusted; overrides global",
            `Global (${t.env.globalAgentsDir})`,
            "Back",
          ]);
          return options.find((option) => option.startsWith("Project"))!;
        },
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "scoped-role", "desc");
      await showManualWizard(ctx as any, "/definitely/not/a/role/dir");
      expect(existsSync(rolePath(t.env, "project", "scoped-role"))).toBe(false);
      expect(ctx._calls.select[0]?.title).toContain("Create role — choose scope");
    } finally {
      t.cleanup();
    }
  });

  it("writes global scope when the global directory is passed", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "global-agent", "Global agent");
      await showManualWizard(ctx as any, t.env.globalAgentsDir);
      expect(existsSync(rolePath(t.env, "global", "global-agent"))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "global-agent"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});

describe("showCreateWizard", () => {
  it("cancels when location is cancelled", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("select", undefined);
      await showCreateWizard(ctx as any, {} as any, {} as any);
      expect(ctx._calls.select.length).toBe(1);
      expect(ctx._calls.select[0]?.title).toBe("Choose location");
      expect(ctx._calls.select[0]?.options).toEqual([
        "Project (.pi/agents/)",
        `Personal (${t.env.globalAgentsDir})`,
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("cancels a project choice revoked while the location chooser is open despite cached host trust", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("select", (_title: string, options: string[]) => {
        new ProjectTrustStore(t.env.agentDir).set(t.projectDir, false);
        return options.find((option) => option.startsWith("Project"));
      });
      await showCreateWizard(ctx as any, {} as any, {} as any);
      expect(ctx._trusted).toBe(true);
      expect(ctx._calls.editor).toEqual([]);
      expect(ctx._calls.notify.some((entry) => entry.message.includes("Project trust was revoked"))).toBe(true);
      expect(existsSync(t.env.projectAgentsDir)).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("opens the generation description directly after choosing a trusted project location", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toBe("Choose location");
          expect(options).toEqual(["Project (.pi/agents/)", `Personal (${t.env.globalAgentsDir})`]);
          return "Project (.pi/agents/)";
        },
      );
      ctx.answer("editor", "Build a small specialist");
      ctx.answer("input", "bad name");
      await showCreateWizard(ctx as any, {} as any, {} as any);
      expect(ctx._calls.select).toHaveLength(1);
      expect(ctx._calls.editor).toHaveLength(1);
      expect(ctx._calls.editor[0]?.title).toContain("Describe the outcome");
      expect(ctx._calls.notify.some((entry) => entry.level === "warning")).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "bad name"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("does not write a project blueprint when trust is revoked during confirmation despite cached host trust", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        "Project (.pi/agents/)",
        "Single specialist agent",
        "Safe least-privilege defaults",
        "Do not create skills",
        "On demand only",
      );
      ctx.answer("editor", "Build a small specialist");
      ctx.answer("input", "my-specialist");
      ctx.answer("confirm", (title: string) => {
        expect(title).toBe("Create this agent system?");
        new ProjectTrustStore(t.env.agentDir).set(t.projectDir, false);
        return true;
      });
      const manager = {
        spawnAndWait: vi.fn(async () => ({
          id: "arch-trust-revoked",
          status: "completed",
          result: JSON.stringify({
            summary: "Trust-revocation test",
            warnings: [],
            agents: [{
              name: "my-specialist",
              primary: true,
              content: "---\ndescription: Test specialist\ntools: read\nextensions: false\nisolated: true\nprompt_mode: replace\n---\n\nPerform the requested work.\n",
            }],
            skills: [],
            schedule: null,
          }),
        })),
        resume: vi.fn(),
      } as any;

      await showCreateWizard(ctx as any, {} as any, manager);

      expect(ctx._trusted).toBe(true);
      expect(manager.spawnAndWait).toHaveBeenCalledTimes(1);
      expect(existsSync(rolePath(t.env, "project", "my-specialist"))).toBe(false);
      expect(ctx._calls.notify.some((entry) => entry.message.includes("Project trust was revoked"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("cancels project creation if the session changes while blueprint confirmation is open", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        "Project (.pi/agents/)",
        "Single specialist agent",
        "Safe least-privilege defaults",
        "Do not create skills",
        "On demand only",
      );
      ctx.answer("editor", "Build a small specialist");
      ctx.answer("input", "my-specialist");
      ctx.answer("confirm", (title: string) => {
        expect(title).toBe("Create this agent system?");
        (ctx as any)._changeSession("replacement-session");
        return true;
      });
      const manager = {
        spawnAndWait: vi.fn(async () => ({
          id: "arch-session-changed",
          status: "completed",
          result: JSON.stringify({
            summary: "Session-binding test",
            warnings: [],
            agents: [{
              name: "my-specialist",
              primary: true,
              content: "---\ndescription: Test specialist\ntools: read\nextensions: false\nisolated: true\nprompt_mode: replace\n---\n\nPerform the requested work.\n",
            }],
            skills: [],
            schedule: null,
          }),
        })),
      } as any;

      await showCreateWizard(ctx as any, {} as any, manager);

      expect(existsSync(rolePath(t.env, "project", "my-specialist"))).toBe(false);
      expect(ctx._calls.notify.some((entry) => entry.message.includes("original session changed"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("offers only Personal when project is untrusted and opens generation there", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t, false);
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toBe("Choose location");
          expect(options).toEqual([`Personal (${t.env.globalAgentsDir})`]);
          return options[0];
        },
      );
      ctx.answer("editor", undefined);
      await showCreateWizard(ctx as any, {} as any, {} as any);
      expect(ctx._calls.select).toHaveLength(1);
      expect(ctx._calls.editor[0]?.title).toContain("Describe the outcome");
      expect(existsSync(t.env.projectAgentsDir)).toBe(false);
      expect(existsSync(t.env.globalAgentsDir)).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("stops cleanly when the generation description is cancelled", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("select", "Project (.pi/agents/)");
      ctx.answer("editor", undefined);
      await showCreateWizard(ctx as any, {} as any, {} as any);
      expect(ctx._calls.select.length).toBe(1);
      expect(ctx._calls.editor[0]?.title).toContain("Describe the outcome");
      expect(existsSync(t.env.projectAgentsDir)).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});

describe("showGenerateWizard blueprint repair safety", () => {
  it("reports an explicit warning when unsafe resume is refused", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("editor", "Build a small specialist");
      ctx.answer("input", "my-specialist");
      ctx.answer(
        "select",
        "Single specialist agent",
        "Safe least-privilege defaults",
        "Do not create skills",
        "On demand only",
      );
      const manager = {
        spawnAndWait: vi.fn(async () => ({
          id: "arch-1",
          status: "completed",
          result: "not valid json",
        })),
        resume: vi.fn(async () => {
          throw new Error("Cannot safely resume: previous child transcript is unavailable");
        }),
      } as any;
      await showGenerateWizard(
        ctx as any,
        t.env.projectAgentsDir,
        {} as any,
        manager,
      );
      expect(manager.resume).toHaveBeenCalledTimes(1);
      const warnings = ctx._calls.notify.filter((n) => n.level === "warning").map((n) => n.message);
      expect(
        warnings.some((text) =>
          text.includes(
            "Claude session could not be safely resumed: Cannot safely resume: previous child transcript is unavailable",
          ),
        ),
      ).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "my-specialist"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("rejects an invalid generated agent name before selecting architecture or writing files", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer("editor", "Build something");
      ctx.answer("input", "bad name");
      const manager = { spawnAndWait: vi.fn(), resume: vi.fn() } as any;
      await showGenerateWizard(ctx as any, t.env.projectAgentsDir, {} as any, manager);
      expect(manager.spawnAndWait).not.toHaveBeenCalled();
      expect(ctx._calls.select).toEqual([]);
      expect(ctx._calls.notify.some((n) => n.level === "warning")).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "bad name"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});
