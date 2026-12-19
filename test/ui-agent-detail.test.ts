import { describe, expect, it, vi } from "vitest";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  rolePath,
  writeRole,
} from "./role-test-helpers.js";

const host = vi.hoisted(() => ({ agentDir: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAgentDir: () => host.agentDir };
});

const { showAgentDetail } = await import("../src/ui/agent-detail.js");

const valid = (description: string) => `---\ndescription: ${description}\ntools: read\n---\n\nBody\n`;

describe("showAgentDetail", () => {
  it("opens the selected project copy when both project and global copies exist", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      writeRole(t.env, "project", "custom-agent", valid("project custom"));
      writeRole(t.env, "global", "custom-agent", valid("global custom"));
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", (title: string, options: string[]) => {
        expect(title).toContain("Role configuration — custom-agent");
        expect(title).toContain("Editing: Project");
        expect(options).toContain("Identity · Description: project custom");
        expect(options).not.toContain("Identity · Description: global custom");
        return "Back";
      });
      await showAgentDetail(ctx as any, "custom-agent");
      expect(ctx._calls.select.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });

  it("falls back to the global copy when no project copy exists", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      writeRole(t.env, "global", "custom-agent", valid("global only"));
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", (title: string, options: string[]) => {
        expect(title).toContain("Role configuration — custom-agent");
        expect(title).toContain("Editing: Global");
        expect(options).toContain("Identity · Description: global only");
        return "Back";
      });
      await showAgentDetail(ctx as any, "custom-agent");
    } finally {
      t.cleanup();
    }
  });

  it("opens the built-in role menu when no file copy exists", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", undefined);
      await showAgentDetail(ctx as any, "Explore");
      expect(ctx._calls.select[0]?.title).toContain("Built-in role: Explore");
      expect(ctx._calls.select[0]?.options).toEqual([
        "Eject into an editable override (create without tools: all)",
        "Disable (create a pure enabled:false stub)",
        "Back",
      ]);
    } finally {
      t.cleanup();
    }
  });

  it("never reads an untrusted project copy and opens global instead", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      writeRole(t.env, "project", "custom-agent", valid("SECRET project content"));
      writeRole(t.env, "global", "custom-agent", valid("public global"));
      const ctx = createScriptedCtx({ env: t.env, trusted: false });
      ctx.answer("select", (title: string, options: string[]) => {
        expect(title).toContain("Editing: Global");
        expect(title).not.toContain("SECRET");
        expect(options).toContain("Identity · Description: public global");
        return "Back";
      });
      await showAgentDetail(ctx as any, "custom-agent");
      expect(JSON.stringify(ctx._calls.select)).not.toContain("SECRET");
    } finally {
      t.cleanup();
    }
  });

  it("honors an explicit file override target", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      writeRole(t.env, "project", "custom-agent", valid("project copy"));
      const globalPath = writeRole(t.env, "global", "custom-agent", valid("explicit global"));
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", (title: string, options: string[]) => {
        expect(title).toContain("Editing: Global");
        expect(options).toContain("Identity · Description: explicit global");
        return "Back";
      });
      await showAgentDetail(ctx as any, "custom-agent", { path: globalPath, location: "personal" });
      expect(ctx._calls.select.length).toBe(1);
    } finally {
      t.cleanup();
    }
  });

  it("warns when the requested role does not exist at all", async () => {
    const t = makeRoleTestEnv();
    try {
      host.agentDir = t.env.agentDir;
      const ctx = createScriptedCtx({ env: t.env });
      await showAgentDetail(ctx as any, "nope");
      expect(ctx.ui.notify).toBeDefined();
      expect(ctx._calls.select.length).toBe(0);
    } finally {
      t.cleanup();
    }
  });
});
