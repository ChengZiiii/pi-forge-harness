import { describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import {
  createScriptedCtx,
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

const { ejectAgent, disableAgent, enableAgent } = await import("../src/ui/agent-actions.js");
const { parseRoleDocument } = await import("../src/forge/pool/role-document.js");

const configPick = (prefix: string) => (title: string, options: string[]) => {
  if (!title.includes("Role configuration —")) {
    throw new Error(`Expected configuration page, got: ${title.split("\n")[0]}`);
  }
  const found = options.find((option) => option.startsWith(prefix));
  if (!found) throw new Error(`Missing config option '${prefix}' in: ${options.join(" | ")}`);
  return found;
};

const pick = (titlePart: string, prefix: string) => (title: string, options: string[]) => {
  if (!title.includes(titlePart)) {
    throw new Error(`Expected dialog '${titlePart}', got: ${title.split("\n")[0]}`);
  }
  const found = options.find((option) => option.startsWith(prefix));
  if (!found) throw new Error(`Missing option '${prefix}' in: ${options.join(" | ")}`);
  return found;
};

function ctxFor(t: ReturnType<typeof makeRoleTestEnv>, trusted = true) {
  host.agentDir = t.env.agentDir;
  return createScriptedCtx({ env: t.env, trusted });
}

describe("ejectAgent (built-in definition → protected override draft)", () => {
  it("ejects Explore into project scope without tools: all and preserves built-in semantics", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toBe("Choose location");
          expect(options).toEqual([
            "Project (.pi/agents/)",
            `Global (${t.env.globalAgentsDir})`,
          ]);
          return "Project (.pi/agents/)";
        },
        configPick("Preview & save"),
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      await ejectAgent(ctx as any, "Explore", {
        description: "ignored legacy cfg",
        systemPrompt: "ignored",
        promptMode: "append",
      } as any);

      const path = rolePath(t.env, "project", "Explore");
      expect(existsSync(path)).toBe(true);
      const raw = readRole(path);
      expect(raw).not.toContain("tools: all");
      expect(raw).toContain("prompt_mode: replace");
      expect(raw).not.toContain("ignored legacy cfg");
      const parsed = parseRoleDocument(raw);
      expect(parsed.valid).toBe(true);
      expect(String(parsed.data.description)).toContain("Fast codebase exploration agent");
      expect(String(parsed.data.tools)).toContain("read");
      expect(String(parsed.data.tools)).not.toContain("write");
      expect(raw).toContain("file search specialist");
      expect(raw).not.toContain("tools: all");
    } finally {
      t.cleanup();
    }
  });

  it("offers only Global on an untrusted project and writes nothing on cancel", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t, false);
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toBe("Choose location");
          expect(options).toEqual([`Global (${t.env.globalAgentsDir})`]);
          return undefined;
        },
      );
      await ejectAgent(ctx as any, "Explore");
      expect(existsSync(rolePath(t.env, "global", "Explore"))).toBe(false);
      expect(existsSync(rolePath(t.env, "project", "Explore"))).toBe(false);
      expect(ctx._calls.select.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });

  it("warns for an unknown built-in name and writes nothing", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      await ejectAgent(ctx as any, "NoSuchRole");
      expect(ctx._calls.notify).toContainEqual({
        message: expect.stringContaining('Built-in role "NoSuchRole" was not found'),
        level: "warning",
      });
      expect(ctx._calls.select).toEqual([]);
    } finally {
      t.cleanup();
    }
  });
});

describe("disableAgent", () => {
  it("notifies without writing when the selected copy is already disabled", async () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\ndescription: test\nenabled: false\ntools: read\n---\n\nhello\n";
      const path = writeRole(t.env, "project", "test-agent", raw);
      const ctx = ctxFor(t);
      await disableAgent(ctx as any, "test-agent");
      expect(ctx._calls.notify).toContainEqual({
        message: expect.stringContaining("already disabled (no write)"),
        level: "info",
      });
      expect(ctx._calls.select).toEqual([]);
      expect(readRole(path)).toBe(raw);
    } finally {
      t.cleanup();
    }
  });

  it("structurally sets enabled: false while preserving comments, body and other fields", async () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\n# keep me\ndescription: test\ntools: read\ncustom_key: keep\n---\n\nhello\n";
      const path = writeRole(t.env, "project", "test-agent", raw);
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      await disableAgent(ctx as any, "test-agent");
      const next = readRole(path);
      expect(next).toContain("# keep me");
      expect(next).toContain("custom_key: keep");
      expect(next).toContain("hello");
      const parsed = parseRoleDocument(next);
      expect(parsed.valid).toBe(true);
      expect(parsed.data.enabled).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("creates a pure enabled:false stub for a built-in role with no override file", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toBe("Choose location");
          expect(options).toEqual([
            "Project (.pi/agents/)",
            `Global (${t.env.globalAgentsDir})`,
          ]);
          return "Project (.pi/agents/)";
        },
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      await disableAgent(ctx as any, "Plan");
      const path = rolePath(t.env, "project", "Plan");
      expect(existsSync(path)).toBe(true);
      const raw = readRole(path);
      expect(raw).toBe("---\nenabled: false\n---\n");
      expect(raw).not.toContain("tools: all");
    } finally {
      t.cleanup();
    }
  });

  it("warns for an unknown non-built-in role with no file", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      await disableAgent(ctx as any, "ghost");
      expect(ctx._calls.notify).toContainEqual({
        message: expect.stringContaining('Role "ghost" was not found'),
        level: "warning",
      });
      expect(existsSync(rolePath(t.env, "project", "ghost"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});

describe("enableAgent", () => {
  it("removes the disabled state through a structured update and keeps body bytes", async () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\n# keep comment\nenabled: false\ndescription: test\ntools: read\n---\n\nhello\n";
      const path = writeRole(t.env, "global", "test-agent", raw);
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      await enableAgent(ctx as any, "test-agent");
      const next = readRole(path);
      expect(next).toContain("# keep comment");
      expect(next).toContain("hello");
      const parsed = parseRoleDocument(next);
      expect(parsed.valid).toBe(true);
      expect(parsed.data.enabled).not.toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("deletes a pure disabled built-in stub after confirmation", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "project", "Explore", "---\nenabled: false\n---\n");
      const ctx = ctxFor(t);
      ctx.answer(
        "select",
        pick("Preview — confirm before save", "Confirm"),
        pick("Operation:", "Back to Role Pool"),
      );
      await enableAgent(ctx as any, "Explore");
      expect(existsSync(path)).toBe(false);
      expect(ctx._calls.select[0]?.title).toContain("Preview — confirm before save");
    } finally {
      t.cleanup();
    }
  });

  it("notifies when there is no role file to enable and writes nothing", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = ctxFor(t);
      await enableAgent(ctx as any, "ghost");
      expect(ctx._calls.notify).toContainEqual({
        message: expect.stringContaining("has no role file; nothing to enable"),
        level: "info",
      });
      expect(ctx._calls.select).toEqual([]);
      expect(existsSync(rolePath(t.env, "project", "ghost"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("returns to the editor when preview is cancelled without changing the file", async () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\nenabled: false\ndescription: cancel test\ntools: read\n---\n\nbody\n";
      const path = writeRole(t.env, "project", "cancel-role", raw);
      const ctx = ctxFor(t);
      ctx.answer("select", pick("Preview — confirm before save", "Back to editor"));
      await enableAgent(ctx as any, "cancel-role");
      expect(readRole(path)).toBe(raw);
      expect(ctx._calls.select.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });
});
