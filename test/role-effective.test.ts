import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import {
  buildRoleEffectiveViews,
  effectiveSourceLabel,
  evaluatePermissions,
  roleStatusLabel,
  summarizeEffectiveForView,
} from "../src/forge/pool/role-effective.js";
import { BUILTIN_TOOL_NAMES } from "../src/agent-types.js";
import { READ_ONLY_TOOLS } from "../src/readonly-helpers.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { makeRoleTestEnv, writeRaw, writeRole } from "./role-test-helpers.js";

const scans = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock(import("node:fs"), async original => {
  const fs = await original();
  return { ...fs, readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
    scans.paths.push(String(args[0]));
    return fs.readdirSync(...args);
  } };
});

const VALID = "---\ndescription: copy\ntools: read, grep\nprompt_mode: replace\n---\n\nB\n";

describe("effective source precedence and trust", () => {
  it("selects project over global over builtin copy and marks shadowed flags", async () => {
    const t = makeRoleTestEnv();
    try {
      const p = "---\ndescription: project wins\ntools: read\n---\n\nP\n";
      const g = "---\ndescription: global copy\ntools: read, grep\n---\n\nG\n";
      writeRole(t.env, "project", "shared", p);
      writeRole(t.env, "global", "shared", g);
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const same = views.filter((v) => v.target.roleName.toLowerCase() === "shared");
      const project = same.find((v) => v.target.scope === "project")!;
      const global = same.find((v) => v.target.scope === "global")!;
      expect(same.some((v) => v.target.scope === "builtin")).toBe(false);

      writeRole(t.env, "project", "Explore", "---\ndescription: project explore\ntools: read\n---\n\nPE\n");
      writeRole(t.env, "global", "Explore", "---\ndescription: global explore\ntools: read, grep\n---\n\nGE\n");
      const exploreViews = await buildRoleEffectiveViews(t.env, undefined);
      const builtin = exploreViews.find((v) => v.target.scope === "builtin" && v.target.roleName === "Explore");
      expect(project.active).toBe(true);
      expect(project.effectiveBlocked).toBe(false);
      expect(project.effectiveSource?.key).toBe(project.target.key);
      expect(effectiveSourceLabel(project)).toMatch(/^Project \(/);
      expect(roleStatusLabel(project)).toBe("active");
      expect(global.active).toBe(false);
      expect(global.shadowed).toBe(true);
      expect(global.shadowedBy?.key).toBe(project.target.key);
      expect(roleStatusLabel(global)).toBe("shadowed");
      expect(global.sourceDiagnostics.join("\n")).toMatch(/shadowed/i);
      expect(builtin?.active).toBe(false);
      expect(builtin?.shadowed).toBe(true);
      expect(builtin?.raw).not.toContain("project explore");
      expect(builtin?.sourceDiagnostics.join("\n")).toMatch(/shadowed by project copy/i);
    } finally {
      t.cleanup();
    }
  });

  it("keeps the effective copy authoritative when disabled; lower copies do not silently take over", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "blocked", "---\ndescription: off\ntools: read\nenabled: false\n---\n\nP\n");
      writeRole(t.env, "global", "blocked", VALID);
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const project = views.find((v) => v.target.scope === "project" && v.target.roleName === "blocked")!;
      const global = views.find((v) => v.target.scope === "global" && v.target.roleName === "blocked")!;
      expect(project.active).toBe(true);
      expect(project.enabled).toBe(false);
      expect(project.effectiveBlocked).toBe(true);
      expect(roleStatusLabel(project)).toBe("disabled");
      expect(project.sourceDiagnostics.join("\n")).toMatch(/disabled/i);
      expect(global.active).toBe(false);
      expect(global.shadowed).toBe(true);
      expect(global.enabled).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("reports parse errors on the active copy distinctly", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "broken", "---\ndescription: [unclosed\n---\n");
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const broken = views.find((v) => v.target.scope === "project" && v.target.roleName === "broken")!;
      expect(broken.parseErrors.length).toBeGreaterThan(0);
      expect(broken.active).toBe(true);
      expect(broken.effectiveBlocked).toBe(true);
      expect(roleStatusLabel(broken)).toBe("parse error");
      expect(broken.sourceDiagnostics.join("\n")).toMatch(/parse|validation/i);
    } finally {
      t.cleanup();
    }
  });

  it("never reads or applies untrusted project role files", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "private", "---\ndescription: secret project\ntools: read\n---\n\nTOPSECRET\n");
      writeRole(t.env, "global", "private", VALID);
      const untrusted = { ...t.env, projectTrusted: false };
      const views = await buildRoleEffectiveViews(untrusted, undefined);
      expect(views.some((v) => v.target.scope === "project")).toBe(false);
      expect(JSON.stringify(views)).not.toContain("TOPSECRET");
      const explicitProject = resolveRoleTarget(untrusted, "private", "project");
      const explicitViews = await buildRoleEffectiveViews(untrusted, undefined, [
        explicitProject,
        ...views.map((v) => v.target),
      ]);
      const explicitView = explicitViews.find((v) => v.target.key === explicitProject.key)!;
      expect(explicitView.raw).toBeUndefined();
      expect(explicitView.parseErrors.join("\n")).toMatch(/not trusted/i);
      expect(explicitView.active).toBe(false);
      expect(explicitView.permissions.declaredTools).toBe("default");
    } finally {
      t.cleanup();
    }
  });

  it("summarizes selected versus effective state without claiming shadowed copies are active", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "summed", "---\ndescription: p\ntools: read\n---\n\nP\n");
      writeRole(t.env, "global", "summed", VALID);
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const global = views.find((v) => v.target.scope === "global" && v.target.roleName === "summed")!;
      const summary = summarizeEffectiveForView(global).join("\n");
      expect(summary).toContain("Editing: Global");
      expect(summary).toContain("Status: shadowed");
      expect(summary).toMatch(/Effective source: none|Effective source:/);
    } finally {
      t.cleanup();
    }
  });
});

describe("evaluatePermissions", () => {
  it("derives default tools, explicit none, wildcard, invalid declarations and denials", () => {
    const t = makeRoleTestEnv();
    try {
      const base = { roleName: "worker", env: t.env };
      const defaults = evaluatePermissions({ ...base, data: {} });
      expect(defaults.declaredTools).toBe("default");
      expect(defaults.effectiveTools).toEqual(BUILTIN_TOOL_NAMES);
      expect(defaults.notes.join("\n")).toMatch(/Default tools/i);
      expect(defaults.extensions).toBe(true);
      expect(defaults.skills).toBe(true);
      expect(defaults.skillsStatus).toBe("inherit");

      const none = evaluatePermissions({ ...base, data: { tools: "none" } });
      expect(none.declaredTools).toBe("none");
      expect(none.effectiveTools).toEqual([]);
      expect(none.deniedTools.find((d) => d.name === "read")?.reason).toMatch(/tools: none/);

      const wildcard = evaluatePermissions({ ...base, data: { tools: "*" } });
      expect(wildcard.declaredTools).toBe("wildcard");
      expect(wildcard.effectiveTools).toEqual(BUILTIN_TOOL_NAMES);
      expect(wildcard.notes.join("\n")).toMatch(/expands to all built-in tools/i);

      const invalid = evaluatePermissions({ ...base, data: { tools: "all" } });
      expect(invalid.declaredTools).toBe("invalid");
      expect(invalid.effectiveTools).toEqual([]);
      expect(invalid.declaredToolsLabel).toMatch(/invalid/i);
      expect(invalid.deniedTools.find((d) => d.name === "read")?.reason).toMatch(/invalid tools/i);

      const partial = evaluatePermissions({
        ...base,
        data: { tools: "read, grep, bash", disallowed_tools: "bash, edit" },
      });
      expect(partial.declaredTools).toBe("list");
      expect(partial.effectiveTools).toEqual(["read", "grep"]);
      expect(partial.deniedTools.find((d) => d.name === "bash")?.reason).toMatch(/disallowed_tools/);
      expect(partial.deniedTools.find((d) => d.name === "edit")?.reason).toMatch(/disallowed_tools/);
      expect(partial.deniedTools.find((d) => d.name === "write")?.reason).toMatch(/not in declared/i);

      const configured = evaluatePermissions({
        ...base,
        data: {},
        config: {
          name: "fromconfig",
          description: "c",
          systemPrompt: "",
          toolsSpecified: true,
          builtinToolNames: ["read"],
          extensions: true,
          skills: true,
          promptMode: "replace",
        },
      });
      expect(configured.declaredTools).toBe("list");
      expect(configured.effectiveTools).toEqual(["read"]);
    } finally {
      t.cleanup();
    }
  });

  it("bounds read-only presets to READ_ONLY_TOOLS, disables extensions and explains denials", () => {
    const t = makeRoleTestEnv();
    try {
      const explicit = evaluatePermissions({
        roleName: "Explore",
        env: t.env,
        data: { tools: "read, grep, bash, write", extensions: "ext-a", skills: "skill-a" },
      });
      expect(explicit.readOnlyPreset).toBe(true);
      expect(explicit.readOnlyEnforced).toBe(true);
      expect(explicit.effectiveTools).toEqual(["read", "grep"].filter((x) => READ_ONLY_TOOLS.includes(x)));
      expect(explicit.extensions).toBe(false);
      expect(explicit.notes.join("\n")).toMatch(/read-only/i);
      expect(explicit.deniedTools.find((d) => d.name === "bash")?.reason).toMatch(/read-only built-in role/);
      expect(explicit.deniedTools.find((d) => d.name === "write")?.reason).toMatch(/read-only built-in role/);
      for (const role of ["plan", "Analysis", "EXPLORE"]) {
        const preset = evaluatePermissions({ roleName: role, env: t.env, data: { tools: "*" } });
        expect(preset.readOnlyPreset).toBe(true);
        expect(preset.effectiveTools.every((tool) => READ_ONLY_TOOLS.includes(tool))).toBe(true);
        expect(preset.extensions).toBe(false);
      }
      const normal = evaluatePermissions({ roleName: "Custom", env: t.env, data: { tools: "bash" } });
      expect(normal.readOnlyPreset).toBe(false);
      expect(normal.effectiveTools).toEqual(["bash"]);
    } finally {
      t.cleanup();
    }
  });

  it("parses permission values, legacy inherit fields and empty/disabled selections", () => {
    const t = makeRoleTestEnv();
    try {
      const base = { roleName: "worker", env: t.env };
      const list = evaluatePermissions({ ...base, data: { extensions: "ext-a, ext-b", skills: ["skill-a"] } });
      expect(list.extensions).toEqual(["ext-a", "ext-b"]);
      expect(list.skills).toEqual(["skill-a"]);
      expect(list.skillsStatus).toBe("selected");
      expect(list.configuredSkillsNotFound).toContain("skill-a");

      expect(evaluatePermissions({ ...base, data: { extensions: [] } }).extensions).toBe(false);
      expect(evaluatePermissions({ ...base, data: { skills: "" } }).skills).toBe(true);
      expect(evaluatePermissions({ ...base, data: { skills: "inherit" } }).skills).toBe(true);
      expect(evaluatePermissions({ ...base, data: { extensions: "none" } }).extensions).toBe(false);
      expect(evaluatePermissions({ ...base, data: { extensions: "inherit", skills: false } }).skillsStatus).toBe("disabled");
      expect(evaluatePermissions({ ...base, data: { inherit_extensions: "legacy-ext", inherit_skills: "legacy-skill" } }))
        .toMatchObject({ extensions: ["legacy-ext"], skills: ["legacy-skill"] });
      expect(evaluatePermissions({ ...base, data: { extensions: "new-ext", inherit_extensions: "legacy-ext" } }).extensions)
        .toEqual(["new-ext"]);
    } finally {
      t.cleanup();
    }
  });

  it("scans each skill root once per role screen and never when disabled", async () => {
    const t = makeRoleTestEnv();
    try {
      const root = join(t.env.agentDir, "skills");
      for (let i = 0; i < 150; i++) writeRaw(join(root, `skill-${i}`, "SKILL.md"), `---
name: valid
---
body`);
      for (let i = 0; i < 8; i++) writeRole(t.env, "global", `worker-${i}`, `---
skills: skill-${i}
---
body`);
      scans.paths = [];
      const views = await buildRoleEffectiveViews(t.env, undefined);
      expect(views.filter(v => v.target.roleName.startsWith("worker-")).length).toBe(8);
      expect(scans.paths.filter(path => path === root)).toHaveLength(1);
      scans.paths = [];
      const disabled = resolveRoleTarget(t.env, "worker-0", "global");
      writeRole(t.env, "global", "worker-0", `---
skills: false
---
body`);
      await buildRoleEffectiveViews(t.env, undefined, [disabled]);
      expect(scans.paths.filter(path => path === root)).toHaveLength(0);
    } finally { t.cleanup(); }
  });

  it("uses worker cross-tool roots and skips hidden directories", () => {
    const t = makeRoleTestEnv();
    try {
      writeRaw(join(t.env.cwd, ".agents", "skills", "worker-skill", "SKILL.md"), "worker");
      writeRaw(join(t.env.cwd, ".agents", "skills", ".hidden", "invisible", "SKILL.md"), "hidden");
      const found = evaluatePermissions({ roleName: "worker", env: t.env, data: { skills: "worker-skill, invisible" } });
      expect(found.discoveredSkills).toContain("worker-skill");
      expect(found.discoveredSkills).not.toContain("invisible");
      expect(found.configuredSkillsNotFound).toEqual(["invisible"]);
      expect(evaluatePermissions({ roleName: "worker", env: t.env, data: { skills: false } }).discoveredSkills).toEqual([]);
    } finally { t.cleanup(); }
  });

  it("discovers existing skills and flags selected skills that are not found", () => {
    const t = makeRoleTestEnv();
    try {
      writeRaw(
        join(t.env.agentDir, "skills", "skill-a", "SKILL.md"),
        "---\nname: skill-a\ndescription: A test skill\n---\n\n# Skill A\n",
      );
      writeRaw(
        join(t.env.cwd, ".pi", "skills", "skill-b", "SKILL.md"),
        "---\nname: skill-b\ndescription: Project skill\n---\n\n# Skill B\n",
      );
      const found = evaluatePermissions({
        roleName: "worker",
        env: t.env,
        data: { skills: "skill-a, skill-b" },
      });
      expect(found.discoveredSkills).toEqual(expect.arrayContaining(["skill-a", "skill-b"]));
      expect(found.skillsStatus).toBe("selected");
      expect(found.configuredSkillsNotFound).toEqual([]);
      expect(found.skillsNote).toBeUndefined();

      const missing = evaluatePermissions({
        roleName: "worker",
        env: t.env,
        data: { skills: "skill-a, missing-skill" },
      });
      expect(missing.configuredSkillsNotFound).toEqual(["missing-skill"]);
      expect(missing.skillsNote).toMatch(/not discovered/i);

      const untrusted = { ...t.env, projectTrusted: false };
      const scoped = evaluatePermissions({ roleName: "worker", env: untrusted, data: { skills: "skill-b" } });
      expect(scoped.discoveredSkills).not.toContain("skill-b");
      expect(scoped.configuredSkillsNotFound).toEqual(["skill-b"]);
    } finally {
      t.cleanup();
    }
  });
});
