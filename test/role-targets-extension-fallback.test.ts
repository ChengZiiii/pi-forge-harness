import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatRoleTargetPreview, type RoleTarget } from "../src/role-targets.js";
import { makeRoleTestEnv } from "./role-test-helpers.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    getAgentDir: () => {
      throw new Error("global agent dir unavailable");
    },
  };
});

function target(overrides: Partial<RoleTarget> = {}): RoleTarget {
  return {
    id: "project:coder@rev",
    scopedId: "project:coder",
    source: "project",
    name: "coder",
    status: "effective",
    selectable: true,
    description: "test role",
    contentHash: "abc",
    revision: "rev",
    tools: ["read", "forge_echo_ext"],
    deniedTools: [],
    skills: true,
    extensions: true,
    displayLabel: "Project · coder",
    ...overrides,
  };
}

describe("formatRoleTargetPreview external extension trust lookup", () => {
  it("does not fall back to project .pi/agent when the global agent dir is unavailable", () => {
    const t = makeRoleTestEnv();
    try {
      const source = `export default function (pi) { pi.registerTool({ name: "forge_echo_ext", label: "Echo", description: "Echo", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, async execute() { return { content: [{ type: "text", text: "echo" }] }; } }); }\n`;
      const extPath = join(t.projectDir, "ext.mjs");
      writeFileSync(extPath, source, "utf8");
      const digest = createHash("sha256").update(source, "utf8").digest("hex");
      // Even a project-local registry that would "trust" the extension must be ignored.
      const localAgentDir = join(t.projectDir, ".pi", "agent");
      mkdirSync(localAgentDir, { recursive: true });
      writeFileSync(
        join(localAgentDir, "forgeharness.json"),
        JSON.stringify({ workerExtensions: [{ name: "echo-ext", path: extPath, sha256: digest, roles: ["coder"] }] }),
        "utf8",
      );

      const preview = formatRoleTargetPreview(target(), {
        task: "review",
        sessionId: "session-1",
        cwd: t.projectDir,
      });
      expect(preview).toContain("External extensions: saved inherit allowed external extensions; preflight unavailable");
      expect(preview).toContain("global agent directory unavailable");
      expect(preview).toContain("External extension restriction: global agent directory unavailable; project-local agent directories are never used for trust.");
      expect(preview).toContain("Forge core management remains active");
      expect(preview).not.toContain("preflight effective echo-ext");
      expect(preview).not.toContain("preflight effective none (re-verified at dispatch)");
    } finally {
      t.cleanup();
    }
  });

  it("reports disabled saved state without consulting trust and keeps preflight wording when available", () => {
    const t = makeRoleTestEnv();
    try {
      const preview = formatRoleTargetPreview(target({ extensions: false }), {
        task: "review",
        sessionId: "session-2",
        cwd: t.projectDir,
        agentDir: t.agentDir,
      });
      expect(preview).toContain("External extensions: saved none (disabled); preflight effective none (re-verified at dispatch) · Forge core management remains active");
      expect(preview).toContain("External extension restriction: External extensions are disabled for this role.");
    } finally {
      t.cleanup();
    }
  });
});
