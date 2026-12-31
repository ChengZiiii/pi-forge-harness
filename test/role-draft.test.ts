import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import {
  createEditRoleDraft,
  createEjectDraft,
  createNewRoleDraft,
  discardDraftRawEdit,
  draftIsDirty,
  evaluateDraft,
  rebaseDraftOntoLatest,
  renderDraftCandidate,
  setDraftField,
  setDraftRawEdit,
} from "../src/forge/pool/role-draft.js";
import { readRoleFile } from "../src/forge/pool/role-store.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { makeRegistry, makeRoleTestEnv, readRole, rolePath, writeRole } from "./role-test-helpers.js";

function editDraftFor(t: ReturnType<typeof makeRoleTestEnv>, scope: "project" | "global", name: string, raw: string) {
  const path = writeRole(t.env, scope, name, raw);
  const target = resolveRoleTarget(t.env, name, scope);
  return { path, draft: createEditRoleDraft(t.env, target, parseRoleDocument(raw)) };
}

describe("RoleDraft pure transitions", () => {
  it("builds a new role draft without writing anything and keeps invalid input out of fields", () => {
    const t = makeRoleTestEnv();
    try {
      let draft = createNewRoleDraft(t.env, "project", "");
      expect(existsSync(t.env.projectAgentsDir)).toBe(false);
      const badName = setDraftField(draft, "name", "../evil");
      expect(badName.accepted).toBe(false);
      expect(badName.draft.fields.name).toBe("");
      draft = setDraftField(draft, "name", "reviewer").draft;
      draft = setDraftField(draft, "description", "Code reviewer: checks # and 中文").draft;
      draft = setDraftField(draft, "prompt", "You review code.").draft;
      draft = setDraftField(draft, "maxTurns", "0").draft;
      expect(draft.fields.maxTurns).toBe(0);
      draft = setDraftField(draft, "promptMode", "append").draft;
      const evaluation = evaluateDraft(draft);
      expect(evaluation.canSave).toBe(true);
      expect(evaluation.dirty).toBe(true);
      const candidate = renderDraftCandidate(draft);
      const doc = parseRoleDocument(candidate.content);
      expect(doc.valid).toBe(true);
      expect(doc.data.description).toBe("Code reviewer: checks # and 中文");
      expect(doc.data.max_turns).toBe(0);
      expect(doc.data.prompt_mode).toBe("append");
      expect(existsSync(rolePath(t.env, "project", "reviewer"))).toBe(false);
      // Invalid name is rejected by evaluation/save too.
      const invalid = { ...draft, fields: { ...draft.fields, name: "bad/name" } };
      expect(evaluateDraft(invalid).canSave).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("tracks dirty/no-op and restores no-op when fields revert to baseline", () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\ndescription: original\ntools: read, grep\nprompt_mode: replace\n---\n\nOld\n";
      const { path, draft } = editDraftFor(t, "global", "noop", raw);
      expect(draftIsDirty(draft)).toBe(false);
      expect(evaluateDraft(draft).noop).toBe(true);
      expect(evaluateDraft(draft).canSave).toBe(false);
      expect(renderDraftCandidate(draft).changed).toBe(false);
      const same = setDraftField(draft, "description", "original").draft;
      expect(draftIsDirty(same)).toBe(false);
      expect(evaluateDraft(same).noop).toBe(true);

      const changed = setDraftField(draft, "description", "changed").draft;
      expect(draftIsDirty(changed)).toBe(true);
      expect(changed.dirtyFields).toContain("description");
      const reverted = setDraftField(changed, "description", "original").draft;
      expect(draftIsDirty(reverted)).toBe(false);
      expect(reverted.dirtyFields).not.toContain("description");
      expect(evaluateDraft(reverted).canSave).toBe(false);
      expect(readRole(path)).toBe(raw);

      // Changing prompt only leaves frontmatter untouched and updates body.
      const prompt = setDraftField(draft, "prompt", "New prompt").draft;
      const candidate = renderDraftCandidate(prompt);
      expect(candidate.changed).toBe(true);
      expect(candidate.content).toContain("description: original");
      expect(candidate.content).toContain("New prompt");
      expect(readRole(path)).toBe(raw);
    } finally {
      t.cleanup();
    }
  });

  it("clears legacy skill inheritance when explicitly restoring inherit", () => {
    const t = makeRoleTestEnv();
    try {
      const raw = `---
inherit_skills: false
---

body`;
      const { draft } = editDraftFor(t, "project", "legacy-skill", raw);
      const changed = setDraftField(draft, "skills", { mode: "inherit", names: [] }).draft;
      const candidate = renderDraftCandidate(changed).content;
      expect(candidate).not.toContain("inherit_skills");
    } finally { t.cleanup(); }
  });

  it("preserves unknown fields, comments and invalid-value protection on structured edits", () => {
    const t = makeRoleTestEnv();
    try {
      const raw = [
        "---",
        "# keep this comment",
        "description: original",
        "tools: read, grep",
        "unknown_field:",
        "  nested: [1, 2]",
        "validators:",
        "  - agentId: Explore",
        "    criteria: [ok]",
        "---",
        "",
        "Prompt body with enabled: false",
        "",
      ].join("\n");
      const { draft } = editDraftFor(t, "project", "unknowns", raw);
      const changed = setDraftField(draft, "description", "new: value # 中文").draft;
      const rendered = renderDraftCandidate(changed);
      expect(rendered.changed).toBe(true);
      const doc = parseRoleDocument(rendered.content);
      expect(doc.valid).toBe(true);
      expect(doc.data.description).toBe("new: value # 中文");
      expect(doc.data.unknown_field).toEqual({ nested: [1, 2] });
      expect(doc.data.validators).toEqual([{ agentId: "Explore", criteria: ["ok"] }]);
      expect(doc.body).toBe(parseRoleDocument(raw).body);
      expect(rendered.content).toMatch(/comment/);
      // Invalid values are rejected without mutating the draft.
      const badTurns = setDraftField(changed, "maxTurns", "-1");
      expect(badTurns.accepted).toBe(false);
      expect(badTurns.draft).toBe(changed);
      const badMode = setDraftField(changed, "promptMode", "prepend" as never);
      expect(badMode.accepted).toBe(false);
      const badTools = setDraftField(changed, "tools", { mode: "selected", names: ["read", "not-a-tool"] });
      expect(badTools.accepted).toBe(false);
      expect(badTools.draft.fields.tools.names).toEqual(["read", "grep"]);
      const badRaw = setDraftField(changed, "model", "open/not-registered", { registry: makeRegistry([]) });
      expect(badRaw.accepted).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("validates model/thinking consistency and retains invalid thinking after model changes", () => {
    const t = makeRoleTestEnv();
    try {
      const reasoning = { provider: "open", id: "reasoner", name: "R", reasoning: true, thinkingLevelMap: { off: null, low: "low" } };
      const plain = { provider: "open", id: "plain", name: "P", reasoning: false };
      const registry = makeRegistry([reasoning, plain]);
      const { draft } = editDraftFor(t, "global", "models", "---\ndescription: x\nprompt_mode: replace\n---\n\nB\n");
      const withModel = setDraftField(draft, "model", "open/reasoner", { registry });
      expect(withModel.accepted).toBe(true);
      const withThinking = setDraftField(withModel.draft, "thinking", "low", { registry });
      expect(withThinking.accepted).toBe(true);
      // off is known unsupported for this model and stays rejected.
      const off = setDraftField(withThinking.draft, "thinking", "off", { registry });
      expect(off.accepted).toBe(false);
      expect(off.draft).toBe(withThinking.draft);

      // Switching model keeps existing thinking for review; unsupported blocks evaluation.
      const switched = setDraftField(withThinking.draft, "model", "open/plain", { registry });
      expect(switched.accepted).toBe(true);
      expect(switched.draft.fields.thinking).toBe("low");
      const blocked = evaluateDraft(switched.draft, registry);
      expect(blocked.canSave).toBe(false);
      expect(blocked.errors.some((e) => e.code === "thinking-unsupported" || e.code === "thinking-invalid")).toBe(true);
      expect(blocked.modelEvaluation?.thinking.status).toBe("unsupported");
      // Change only thinking back to off.
      const fixed = setDraftField(switched.draft, "thinking", "off", { registry });
      expect(fixed.accepted).toBe(true);
      expect(evaluateDraft(fixed.draft, registry).canSave).toBe(true);

      // Clear fixed model to inherit: model cleared, thinking retained, unverified confirmation required.
      const inherit = setDraftField(withThinking.draft, "model", "inherit", { registry });
      expect(inherit.accepted).toBe(true);
      expect(inherit.draft.fields.model).toBeUndefined();
      expect(inherit.draft.fields.thinking).toBe("low");
      const inheritEval = evaluateDraft(inherit.draft, registry);
      expect(inheritEval.canSave).toBe(true);
      expect(inheritEval.requiresUnverifiedConfirm).toBe(true);
      expect(inheritEval.errors).toEqual([]);
    } finally {
      t.cleanup();
    }
  });

  it("shares valid raw Markdown with structured fields and retains invalid text without overwriting fields", () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\ndescription: old\ntools: read, grep\nprompt_mode: replace\n---\n\nBody\n";
      const { draft } = editDraftFor(t, "project", "raw", raw);
      const editedRaw = "---\ndescription: from raw\nmodel: open/reasoner\nprompt_mode: replace\nunknown_raw: keep\n---\n\nNew body\n";
      const registry = makeRegistry([{ provider: "open", id: "reasoner", name: "R", reasoning: true }]);
      const applied = setDraftRawEdit(draft, editedRaw, { registry });
      expect(applied.accepted).toBe(true);
      expect(applied.draft.fields.description).toBe("from raw");
      expect(applied.draft.fields.model).toBe("open/reasoner");
      expect(applied.draft.fields.prompt).toBe("New body");
      expect(applied.draft.rawEdit?.valid).toBe(true);
      expect(renderDraftCandidate(applied.draft).content).toBe(editedRaw);

      // Structured edit on valid raw updates the same raw text.
      const structured = setDraftField(applied.draft, "description", "structured", { registry });
      expect(structured.accepted).toBe(true);
      expect(structured.draft.rawEdit?.text).toContain("description: structured");
      expect(structured.draft.rawEdit?.text).toContain("unknown_raw: keep");
      expect(structured.draft.rawEdit?.text).toContain("New body");

      // Invalid raw is retained, blocks structured edits/save, and does not overwrite fields.
      const broken = "---\ndescription: broken\nenabled: maybe\n---\n\nBroken\n";
      const invalid = setDraftRawEdit(draft, broken, { registry });
      expect(invalid.accepted).toBe(false);
      expect(invalid.draft.rawEdit?.valid).toBe(false);
      expect(invalid.draft.rawEdit?.text).toBe(broken);
      expect(invalid.draft.fields.description).toBe("old");
      const blockedEval = evaluateDraft(invalid.draft, registry);
      expect(blockedEval.canSave).toBe(false);
      expect(() => renderDraftCandidate(invalid.draft)).toThrow(/errors/i);
      const blockedField = setDraftField(invalid.draft, "description", "overwrite attempt", { registry });
      expect(blockedField.accepted).toBe(false);
      expect(blockedField.draft.rawEdit?.text).toBe(broken);
      // Discard returns the structured candidate from preserved fields.
      const discarded = discardDraftRawEdit(invalid.draft);
      expect(discarded.rawEdit).toBeUndefined();
      expect(discarded.fields.description).toBe("old");
      expect(evaluateDraft(discarded, registry).canSave).toBe(false); // no-op
      // Parse errors cannot be structured-edited.
      const badDoc = parseRoleDocument(broken);
      const invalidEdit = createEditRoleDraft(t.env, resolveRoleTarget(t.env, "raw", "project"), badDoc);
      expect(evaluateDraft(invalidEdit, registry).canSave).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("ejects built-ins without tools: all, preserves builtin fields, and keeps read-only bounds", () => {
    const t = makeRoleTestEnv();
    try {
      const general = createEjectDraft(t.env, resolveRoleTarget(t.env, "general-purpose", "builtin"));
      expect(general.operation).toBe("eject");
      expect(general.scope).toBe("project");
      const generalRender = renderDraftCandidate(general).content;
      expect(generalRender).not.toMatch(/^tools:\s*all\b/m);
      expect(parseRoleDocument(generalRender).valid).toBe(true);
      const generalDoc = parseRoleDocument(generalRender);
      expect(generalDoc.data.description).toContain("General-purpose");
      expect(generalDoc.data.prompt_mode).toBe("append");
      const generalEval = evaluateDraft(general);
      expect(generalEval.canSave).toBe(true);
      expect(generalEval.permissions?.declaredTools).toBe("default");
      expect(generalEval.permissions?.effectiveTools.length).toBeGreaterThan(0);

      const explore = createEjectDraft(t.env, resolveRoleTarget(t.env, "Explore", "builtin"));
      const exploreRender = renderDraftCandidate(explore).content;
      const exploreDoc = parseRoleDocument(exploreRender);
      expect(exploreDoc.valid).toBe(true);
      expect(exploreDoc.data.tools).toBe("read, grep");
      expect(exploreDoc.data.extensions).toBe(false);
      expect(exploreDoc.data.prompt_mode).toBe("replace");
      const exploreEval = evaluateDraft(explore, makeRegistry([{ provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku", reasoning: true }]));
      expect(exploreEval.canSave).toBe(true);
      expect(exploreEval.permissions?.effectiveTools).toEqual(["read", "grep"]);
      expect(exploreEval.permissions?.extensions).toBe(false);
      // No file exists until a confirmed submit.
      expect(existsSync(rolePath(t.env, "project", "general-purpose"))).toBe(false);
      expect(existsSync(rolePath(t.env, "project", "Explore"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("evaluates permissions with current env and read-only preset bounds", () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "---\ndescription: explore override\ntools: bash, read\nextensions: true\nskills: true\n---\n\nB\n";
      const { draft } = editDraftFor(t, "project", "Explore", raw);
      const trusted = evaluateDraft(draft, undefined, t.env);
      expect(trusted.permissions?.readOnlyPreset).toBe(true);
      expect(trusted.permissions?.effectiveTools).toEqual(["read"]);
      expect(trusted.permissions?.deniedTools.some((d) => d.name === "bash")).toBe(true);
      const untrustedEnv = { ...t.env, projectTrusted: false };
      const untrusted = evaluateDraft(draft, undefined, untrustedEnv);
      expect(untrusted.permissions?.effectiveTools).toEqual(["read"]);
      expect(untrusted.permissions?.extensions).toBe(false);
      // Structured read-only preset passes and preview distinguishes declared vs effective.
      const preset = setDraftField(draft, "tools", { mode: "selected", names: ["read", "grep"] }).draft;
      const withExt = setDraftField(preset, "extensions", { mode: "disabled", names: [] }).draft;
      const evalPreset = evaluateDraft(withExt, undefined, t.env);
      expect(evalPreset.canSave).toBe(true);
      expect(evalPreset.permissions?.declaredToolsLabel).toBe("read, grep");
      expect(evalPreset.permissions?.effectiveTools).toEqual(["read", "grep"]);
      expect(evalPreset.permissions?.extensions).toBe(false);
      const doc = parseRoleDocument(renderDraftCandidate(withExt).content);
      expect(doc.data.tools).toBe("read, grep");
      expect(doc.data.extensions).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("rebases draft fields onto latest disk while preserving dirty edits for review", () => {
    const t = makeRoleTestEnv();
    try {
      const latestRaw = "---\ndescription: latest disk\ntools: read, grep\nprompt_mode: replace\nother: keep\n---\n\nLatest body\n";
      const { draft } = editDraftFor(t, "global", "rebase", "---\ndescription: old\ntools: read, grep\nprompt_mode: replace\n---\n\nOld body\n");
      const edited = setDraftField(draft, "description", "user draft").draft;
      const latestDoc = parseRoleDocument(latestRaw);
      const rebased = rebaseDraftOntoLatest(edited, {
        raw: latestRaw,
        version: "v2",
        document: latestDoc,
      });
      expect(rebased.base?.raw).toBe(latestRaw);
      expect(rebased.base?.version).toBe("v2");
      expect(rebased.fields.description).toBe("user draft");
      expect(rebased.fields.prompt).toBe("Latest body");
      expect(rebased.rawEdit).toBeUndefined();
      const rendered = renderDraftCandidate(rebased);
      expect(rendered.content).toContain("description: user draft");
      expect(rendered.content).toContain("other: keep");
      expect(rendered.content).toContain("Latest body");
      // Baseline unchanged on disk.
      expect(readRole(rolePath(t.env, "global", "rebase"))).toBe("---\ndescription: old\ntools: read, grep\nprompt_mode: replace\n---\n\nOld body\n");
      void readRoleFile;
    } finally {
      t.cleanup();
    }
  });

  it("rejects same-scope case-insensitive collisions and warns on cross-scope and built-in matches", () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "Dual", "---\ndescription: existing project\ntools: read\n---\n\nBody\n");
      writeRole(t.env, "global", "Cross-role", "---\ndescription: existing global\ntools: read\n---\n\nGlobal\n");
      const projectDraft = createNewRoleDraft(t.env, "project", "");

      const collision = setDraftField(projectDraft, "name", "dual");
      expect(collision.accepted).toBe(false);
      expect(collision.draft).toBe(projectDraft);
      expect(collision.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "name-collision", field: "name", severity: "error" }),
      ]));

      const crossProject = setDraftField(projectDraft, "name", "Cross-Role");
      expect(crossProject.accepted).toBe(true);
      expect(crossProject.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "name-cross-scope", field: "name", severity: "warning" }),
      ]));
      expect(evaluateDraft(crossProject.draft).warnings.some((w) => w.code === "name-cross-scope")).toBe(true);

      const builtin = setDraftField(projectDraft, "name", "general-purpose");
      expect(builtin.accepted).toBe(true);
      expect(builtin.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: "name-overrides-builtin", field: "name", severity: "warning" }),
      ]));
      expect(evaluateDraft(builtin.draft).warnings.some((w) => w.code === "name-overrides-builtin")).toBe(true);

      const globalDraft = createNewRoleDraft(t.env, "global", "");
      const crossGlobal = setDraftField(globalDraft, "name", "dual");
      expect(crossGlobal.accepted).toBe(true);
      expect(crossGlobal.diagnostics.some((d) => d.code === "name-cross-scope" && /shadow/i.test(d.message))).toBe(true);

      const forged = { ...crossProject.draft, fields: { ...crossProject.draft.fields, name: "DUAL" } };
      const forgedEval = evaluateDraft(forged);
      expect(forgedEval.canSave).toBe(false);
      expect(forgedEval.errors.some((e) => e.code === "name-collision")).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("keeps legacy inherit_extensions and bytes untouched until extensions is explicitly changed", () => {
    const t = makeRoleTestEnv();
    try {
      const raw = "\uFEFF---\r\n# keep comment\r\ndescription: legacy doc\r\ninherit_extensions: false\r\n---\r\n\r\nLegacy body\r\n";
      const { path, draft } = editDraftFor(t, "global", "legacy-ext", raw);
      expect(renderDraftCandidate(draft)).toEqual({ content: raw, changed: false });
      expect(readRole(path)).toBe(raw);

      // Unrelated structured edits preserve the legacy alias verbatim.
      const described = setDraftField(draft, "description", "legacy updated").draft;
      const describedOut = renderDraftCandidate(described);
      expect(describedOut.changed).toBe(true);
      expect(describedOut.content).toContain("inherit_extensions: false");
      expect(describedOut.content).toContain("# keep comment");
      expect(describedOut.content).not.toMatch(/^extensions:/m);
      expect(readRole(path)).toBe(raw);

      // An explicit extensions edit clears the legacy alias.
      const selected = setDraftField(described, "extensions", { mode: "selected", names: ["trusted-ext"] }).draft;
      const selectedOut = renderDraftCandidate(selected);
      expect(selectedOut.content).not.toContain("inherit_extensions");
      expect(selectedOut.content).toMatch(/^extensions: trusted-ext$/m);
      expect(selectedOut.content).toContain("# keep comment");
      expect(parseRoleDocument(selectedOut.content).body).toBe("\r\nLegacy body\r\n");

      // Returning to inherit is itself an explicit change: the old alias stays cleared.
      const inherited = setDraftField(selected, "extensions", { mode: "inherit", names: [] }).draft;
      const inheritedOut = renderDraftCandidate(inherited);
      expect(inheritedOut.content).not.toContain("inherit_extensions");
      expect(inheritedOut.content).not.toMatch(/^extensions: trusted-ext$/m);
      const inheritedDoc = parseRoleDocument(inheritedOut.content);
      expect(inheritedDoc.valid).toBe(true);
      expect(inheritedDoc.data.extensions).not.toBe(false);
    } finally {
      t.cleanup();
    }
  });
});
