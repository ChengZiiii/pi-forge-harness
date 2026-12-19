import { afterEach, describe, expect, it } from "vitest";
import { selectWorkerDesktopTools } from "../src/forge/desktop/worker-policy.js";
import { scanAgentDirSync } from "../src/custom-agents.js";
import { buildRoleEffectiveViews, evaluatePermissions, summarizeEffectiveForView } from "../src/forge/pool/role-effective.js";
import { validateRoleFields } from "../src/forge/pool/validation.js";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import {
  createEditRoleDraft,
  renderDraftCandidate,
  setDraftField,
} from "../src/forge/pool/role-draft.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { makeRoleTestEnv, writeRole } from "./role-test-helpers.js";

describe("worker desktop tool policy", () => {
  it("defaults to both tools and is strictly subtractive", () => {
    expect(selectWorkerDesktopTools({
      toolNames: ["read", "bash"], toolsSpecified: false, isReadOnly: false,
    })).toEqual(["computer", "computer_status"]);
    expect(selectWorkerDesktopTools({
      computerUse: false, toolNames: ["read", "bash"], toolsSpecified: false, isReadOnly: false,
    })).toEqual([]);
    expect(selectWorkerDesktopTools({
      toolNames: ["read"], toolsSpecified: false, isReadOnly: true,
    })).toEqual([]);
    expect(selectWorkerDesktopTools({
      toolNames: ["read", "bash"], toolsSpecified: false, isReadOnly: false, scopedFiles: true,
    })).toEqual([]);
    expect(selectWorkerDesktopTools({
      toolNames: [], toolsSpecified: false, isReadOnly: false,
    })).toEqual([]);
    expect(selectWorkerDesktopTools({
      toolNames: ["read", "bash"], toolsSpecified: true, isReadOnly: false,
    })).toEqual([]);
    expect(selectWorkerDesktopTools({
      toolNames: ["read", "bash", "computer"], toolsSpecified: true, isReadOnly: false,
    })).toEqual(["computer"]);
    expect(selectWorkerDesktopTools({
      toolNames: ["read", "bash"], toolsSpecified: false, isReadOnly: false, disallowedTools: ["computer"],
    })).toEqual(["computer_status"]);
    expect(selectWorkerDesktopTools({
      toolNames: ["read", "bash"], toolsSpecified: false, isReadOnly: false, disallowedTools: ["*"],
    })).toEqual([]);
  });
});

describe("computer_use role parsing and effective permissions", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it("parses true/false/string/default values and invalidates only the bad copy", () => {
    const t = makeRoleTestEnv();
    cleanups.push(t.cleanup);
    writeRole(t.env, "project", "default-on", "---\ndescription: x\n---\n\nB\n");
    writeRole(t.env, "project", "off", "---\ndescription: x\ncomputer_use: false\n---\n\nB\n");
    writeRole(t.env, "project", "string-off", "---\ndescription: x\ncomputer_use: \"FALSE\"\n---\n\nB\n");
    writeRole(t.env, "project", "string-on", "---\ndescription: x\ncomputer_use: \"True\"\n---\n\nB\n");
    writeRole(t.env, "project", "empty", "---\ndescription: x\ncomputer_use: \"\"\n---\n\nB\n");
    writeRole(t.env, "project", "invalid", "---\ndescription: x\ncomputer_use: maybe\n---\n\nB\n");
    const copies = scanAgentDirSync(t.env.projectAgentsDir, "project");
    const byName = new Map(copies.map((copy) => [copy.name, copy]));
    expect(byName.get("default-on")!.config.computerUse).toBe(true);
    expect(byName.get("off")!.config.computerUse).toBe(false);
    expect(byName.get("string-off")!.config.computerUse).toBe(false);
    expect(byName.get("string-on")!.config.computerUse).toBe(true);
    expect(byName.get("empty")!.config.computerUse).toBe(true);
    expect(byName.get("invalid")!.config.enabled).toBe(false);
    expect(byName.get("invalid")!.errors.join("\n")).toMatch(/invalid role file syntax or field values/);
    const dup = parseRoleDocument("---\ndescription: x\ncomputer_use: true\ncomputer_use: false\n---\n\nB\n");
    expect(dup.valid).toBe(false);
    expect(dup.diagnostics.some((diagnostic) => diagnostic.code === "duplicate-key")).toBe(true);
  });

  it("validates computer_use as boolean-like and rejects bad values", () => {
    const ok = parseRoleDocument("---\ndescription: x\ncomputer_use: false\n---\n\nB\n");
    expect(validateRoleFields(ok.data).filter((d) => d.field === "computer_use" && d.severity === "error")).toEqual([]);
    const bad = parseRoleDocument("---\ndescription: x\ncomputer_use: maybe\n---\n\nB\n");
    expect(validateRoleFields(bad.data).some((d) => d.field === "computer_use" && d.severity === "error")).toBe(true);
  });

  it("shows desktop tools as enabled by default and disabled for false, readers, empty or fixed tool lists", async () => {
    const t = makeRoleTestEnv();
    cleanups.push(t.cleanup);
    writeRole(t.env, "project", "default-on", "---\ndescription: x\n---\n\nB\n");
    writeRole(t.env, "project", "off", "---\ndescription: x\ncomputer_use: false\ntools: read, bash\n---\n\nB\n");
    writeRole(t.env, "project", "fixed", "---\ndescription: x\ntools: read, bash\n---\n\nB\n");
    writeRole(t.env, "project", "empty", "---\ndescription: x\ntools: none\n---\n\nB\n");
    writeRole(t.env, "project", "wild", "---\ndescription: x\ntools: \"*\"\n---\n\nB\n");
    const views = await buildRoleEffectiveViews(t.env, undefined);
    const view = (name: string, scope: "project" | "builtin" = "project") =>
      views.find((entry) => entry.target.scope === scope && entry.target.roleName === name)!;
    expect(view("default-on").permissions.computerUse).toBe(true);
    expect(view("default-on").permissions.computerUseLabel).toBe("enabled");
    expect(view("off").permissions.computerUse).toBe(false);
    expect(view("off").permissions.computerUseLabel).toBe("disabled");
    expect(view("fixed").permissions.computerUse).toBe(false);
    expect(view("empty").permissions.computerUse).toBe(false);
    expect(view("wild").permissions.computerUse).toBe(true);
    expect(view("Explore", "builtin").permissions.computerUse).toBe(false);
    expect(summarizeEffectiveForView(view("default-on")).join("\n")).toMatch(/Desktop tools: enabled/);
    expect(summarizeEffectiveForView(view("off")).join("\n")).toMatch(/Desktop tools: disabled/);
  });

  it("forces desktop tools off when both desktop tools are explicitly disallowed", () => {
    const t = makeRoleTestEnv();
    cleanups.push(t.cleanup);
    const view = evaluatePermissions({
      data: {
        description: "x",
        tools: "read, bash",
        computer_use: true,
        disallowed_tools: "computer, computer_status",
      },
      roleName: "custom",
      env: t.env,
    });
    expect(view.computerUse).toBe(false);
    expect(view.computerUseLabel).toBe("disabled");
  });

  it("preserves computer_use on structural role edits and renders the same value", () => {
    const t = makeRoleTestEnv();
    cleanups.push(t.cleanup);
    const raw = "---\ndescription: original\ncomputer_use: false\ntools: read, bash\n---\n\nBody\n";
    writeRole(t.env, "project", "keep", raw);
    const target = resolveRoleTarget(t.env, "keep", "project");
    const draft = createEditRoleDraft(t.env, target, parseRoleDocument(raw));
    const changed = setDraftField(draft, "description", "changed").draft;
    const rendered = renderDraftCandidate(changed);
    const doc = parseRoleDocument(rendered.content);
    expect(doc.data.description).toBe("changed");
    expect(doc.data.computer_use).toBe(false);
  });
});

