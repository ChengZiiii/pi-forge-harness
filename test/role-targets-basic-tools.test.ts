/**
 * role-targets-basic-tools.test.ts — basicTools denial semantics over the
 * seven-tool catalog (unify-tools-and-permission-modes 2.1, coordinator fix).
 *
 * basicTools is the /agent projection fallback used when role resolution is
 * unavailable. It must apply disallowedTools on every path — including the
 * omitted-tools-key early path — and a bare "*" deny must empty the surface.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_NAMES } from "../src/agent-types.js";
import { loadAgentSourceCopies } from "../src/custom-agents.js";
import { buildRoleTargetSnapshot } from "../src/role-targets.js";

const SEVEN = ["bash", "edit", "find", "grep", "ls", "read", "write"];

function envWith(name: string, frontmatter: string): { root: string; agentDir: string; project: string; snapshotTools: () => string[]; cleanup(): void } {
  const root = mkdtempSync(join(tmpdir(), "pi-forge-basic-tools-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const globalAgents = join(agentDir, "agents");
  mkdirSync(globalAgents, { recursive: true });
  writeFileSync(join(globalAgents, `${name}.md`), `---\nname: ${name}\ndescription: fixture\n${frontmatter}\n---\n\nBody\n`, "utf8");
  return {
    root,
    agentDir,
    project,
    async snapshotTools() {
      const copies = await loadAgentSourceCopies(project, { projectTrusted: true, agentDir });
      const snapshot = buildRoleTargetSnapshot(copies, "n");
      return snapshot.targets.find((t) => t.name === name)?.tools ?? [];
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("role-targets basicTools denial semantics (2.1)", () => {
  it("omitted tools key plus specific denials subtracts from the full catalog", async () => {
    const t = envWith("denied-tool", "disallowed_tools: write, edit");
    try {
      const tools = await t.snapshotTools();
      expect(tools.sort()).toEqual(["bash", "find", "grep", "ls", "read"]);
      expect(new Set(BUILTIN_TOOL_NAMES)).toEqual(new Set(SEVEN));
    } finally {
      t.cleanup();
    }
  });

  it("wildcard tools with a bare '*' deny yields an empty surface", async () => {
    const t = envWith("star-deny", `tools: '*'\ndisallowed_tools: '*'`);
    try {
      expect(await t.snapshotTools()).toEqual([]);
    } finally {
      t.cleanup();
    }
  });

  it("omitted tools key with a bare '*' deny also yields an empty surface", async () => {
    const t = envWith("star-deny-omit", "disallowed_tools: '*'");
    try {
      expect(await t.snapshotTools()).toEqual([]);
    } finally {
      t.cleanup();
    }
  });

  it("wildcard tools minus one specific denial keeps the other six", async () => {
    const t = envWith("star-one-deny", `tools: '*'\ndisallowed_tools: bash`);
    try {
      const tools = await t.snapshotTools();
      expect(tools.sort()).toEqual(["edit", "find", "grep", "ls", "read", "write"]);
    } finally {
      t.cleanup();
    }
  });
});
