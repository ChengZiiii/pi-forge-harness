import { describe, expect, it } from "vitest";
import { existsSync, unlinkSync } from "node:fs";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import {
  createEditRoleDraft,
  createNewRoleDraft,
  markDraftConflict,
  setDraftField,
} from "../src/forge/pool/role-draft.js";
import {
  previewAndSubmitDraft,
  prepareDraftPreview,
  previewAndSubmitFilePlan,
  prepareBuiltinDisablePlan,
  prepareDeleteResetPlan,
  prepareEnableDisablePlan,
  resetSubmittedFilePlansForTests,
  resetSubmittedPlansForTests,
  showConflictRecovery,
  submitDraftPlan,
  submitFilePlan,
} from "../src/ui/role-operations.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  readRole,
  rolePath,
  sha256,
  writeRaw,
  writeRole,
} from "./role-test-helpers.js";

const VALID = "---\ndescription: base role\ntools: read, grep\nprompt_mode: replace\n---\n\nBody line\n";
const VALID_2 = "---\ndescription: my new description\ntools: read, grep\nprompt_mode: replace\n---\n\nMy body\n";

function loadEditDraft(env: any, target: any, rawOverride?: string) {
  const raw = rawOverride ?? (target.exists ? readRole(target.path) : VALID);
  const doc = parseRoleDocument(raw);
  return createEditRoleDraft(env, target, doc);
}

describe("draft preview and submission", () => {
  it("creates a role through preview+confirm with a single protected write", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      const draft = createNewRoleDraft(t.env, "project", "alpha");
      draft.fields.description = "created role";
      draft.fields.prompt = "Prompt body";
      ctx.answer("select", "Confirm save");
      const result = await previewAndSubmitDraft({
        ctx: ctx as any,
        draft,
        currentEnv: () => t.env,
      });
      expect(result.outcome?.ok).toBe(true);
      if (!result.outcome?.ok) return;
      expect(result.outcome.receipt.file.status).toBe("saved");
      expect(result.outcome.receipt.operation).toBe("create");
      expect(result.outcome.fileStatus).toBe("saved");
      const path = rolePath(t.env, "project", "alpha");
      expect(existsSync(path)).toBe(true);
      const content = readRole(path);
      expect(content).toContain("description: created role");
      expect(content).toContain("Prompt body");
      expect(ctx._calls.select.at(-1)?.title).toContain("Preview");
    } finally {
      t.cleanup();
    }
  });

  it("lists each capability warning once in the draft preview", () => {
    const t = makeRoleTestEnv();
    try {
      const draft = createNewRoleDraft(t.env, "project", "warnonce");
      draft.fields.thinking = "low";
      const prepared = prepareDraftPreview(draft, undefined);
      const warnings = prepared.preview.warnings ?? [];
      expect(warnings.filter((w) => /without a fixed model/.test(w))).toHaveLength(1);
      expect(new Set(warnings).size).toBe(warnings.length);
    } finally {
      t.cleanup();
    }
  });

  it("submits at most once per draft identity+fingerprint (repeat Enter never rewrites)", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const draft = createNewRoleDraft(t.env, "project", "once");
      draft.fields.description = "one";
      draft.fields.prompt = "P";
      const first = await submitDraftPlan(draft, { currentEnv: t.env });
      expect(first.ok).toBe(true);
      const path = rolePath(t.env, "project", "once");
      const external = "---\ndescription: external\n---\n\nExternal\n";
      writeRaw(path, external);
      const second = await submitDraftPlan(draft, { currentEnv: t.env });
      expect(second).toBe(first);
      expect(second.ok).toBe(true);
      expect(readRole(path)).toBe(external);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("cancelling preview performs zero writes", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", "Back to editor");
      const draft = createNewRoleDraft(t.env, "project", "cancelled");
      draft.fields.description = "x";
      const result = await previewAndSubmitDraft({ ctx: ctx as any, draft, currentEnv: () => t.env });
      expect(result.outcome).toBeUndefined();
      expect(existsSync(rolePath(t.env, "project", "cancelled"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("edits an existing role and keeps no-op edits write-free", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const path = writeRole(t.env, "global", "worker", VALID);
      const target = resolveRoleTarget(t.env, "worker", "global");
      const draft = loadEditDraft(t.env, target);
      const edited = setDraftField(draft, "description", "my new description").draft;
      const outcome = await submitDraftPlan(edited, { currentEnv: t.env });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.receipt.file.status).toBe("saved");
        expect(outcome.receipt.dirtyFields ?? undefined).toBeUndefined();
      }
      expect(readRole(path)).toContain("description: my new description");
      expect(readRole(path)).toContain("Body line");

      const latest = resolveRoleTarget(t.env, "worker", "global");
      const fresh = loadEditDraft(t.env, latest);
      const before = readRole(path);
      const noopOutcome = await submitDraftPlan(fresh, { currentEnv: t.env });
      expect(noopOutcome.ok).toBe(false);
      if (!noopOutcome.ok) expect(noopOutcome.error.message).toMatch(/cannot be saved/i);
      expect(readRole(path)).toBe(before);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("marks an edit conflict between preview and confirm, preserving draft and external file", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const path = writeRole(t.env, "project", "editor", VALID);
      const target = resolveRoleTarget(t.env, "editor", "project");
      const draft = setDraftField(loadEditDraft(t.env, target), "description", "mine").draft;
      const external = VALID.replace("base role", "external edit");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", () => {
        writeRaw(path, external);
        return "Confirm save";
      });
      const result = await previewAndSubmitDraft({ ctx: ctx as any, draft, currentEnv: () => t.env });
      expect(result.outcome?.ok).toBe(false);
      if (result.outcome && !result.outcome.ok) {
        expect(result.outcome.conflict?.code).toBe("version-conflict");
        expect(result.outcome.conflict?.currentRaw).toBe(external);
      }
      expect(result.draft.conflict?.currentRaw).toBe(external);
      expect(result.draft.fields.description).toBe("mine");
      expect(readRole(path)).toBe(external);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("preserves an existing file on create conflict and keeps external bytes", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const path = rolePath(t.env, "project", "dup");
      const draft = createNewRoleDraft(t.env, "project", "dup");
      draft.fields.description = "mine";
      draft.fields.prompt = "P";
      const external = "---\ndescription: theirs\n---\n\nT\n";
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", () => {
        writeRaw(path, external);
        return "Confirm save";
      });
      const result = await previewAndSubmitDraft({ ctx: ctx as any, draft, currentEnv: () => t.env });
      expect(result.outcome?.ok).toBe(false);
      if (result.outcome && !result.outcome.ok) {
        expect(result.outcome.conflict?.code).toBe("exists");
        expect(result.outcome.conflict?.currentRaw).toBe(external);
      }
      expect(readRole(path)).toBe(external);
      expect(result.draft.fields.description).toBe("mine");
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("stale preview confirmation is rejected after host context changes; global can re-preview, project trust move cannot", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const path = writeRole(t.env, "global", "envg", VALID);
      const target = resolveRoleTarget(t.env, "envg", "global");
      const draft = setDraftField(loadEditDraft(t.env, target), "description", "env change").draft;
      const preview = await submitDraftPlan(draft, {
        currentEnv: t.env,
        expectedFingerprint: "deliberately-wrong",
      });
      // Wait: use a real preview fingerprint via prepareDraftPreview in next block.
      expect(preview.ok).toBe(false);

      const { prepareDraftPreview } = await import("../src/ui/role-operations.js");
      const previewEnv = t.env;
      const prepared = prepareDraftPreview(draft, undefined, undefined, undefined, previewEnv);
      const movedEnv = { ...t.env, cwd: `${t.env.cwd}-moved`, projectAgentsDir: `${t.env.projectAgentsDir}-moved` };
      const stale = await submitDraftPlan(draft, {
        currentEnv: movedEnv,
        expectedFingerprint: prepared.fingerprint,
      });
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.error.name).toBe("RolePreviewStaleError");
      expect(readRole(path)).toBe(VALID);

      // Re-preview in the new cwd; global copy remains manageable (same identity root).
      const preparedNew = prepareDraftPreview(draft, undefined, undefined, undefined, movedEnv);
      const okNew = await submitDraftPlan(draft, {
        currentEnv: movedEnv,
        expectedFingerprint: preparedNew.fingerprint,
      });
      expect(okNew.ok).toBe(true);
      expect(readRole(path)).toContain("env change");

      // Project copy cannot be saved after trust is withdrawn.
      const projectPath = writeRole(t.env, "project", "envp", VALID);
      const projectTarget = resolveRoleTarget(t.env, "envp", "project");
      const pdraft = setDraftField(loadEditDraft(t.env, projectTarget), "description", "proj change").draft;
      const pprepared = prepareDraftPreview(pdraft, undefined, undefined, undefined, t.env);
      const untrustedEnv = { ...t.env, projectTrusted: false };
      const pstale = await submitDraftPlan(pdraft, {
        currentEnv: untrustedEnv,
        expectedFingerprint: pprepared.fingerprint,
      });
      expect(pstale.ok).toBe(false);
      expect(readRole(projectPath)).toBe(VALID);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });
});

describe("conflict recovery", () => {
  async function conflicted(t: ReturnType<typeof makeRoleTestEnv>, externalSuffix: string) {
    const path = writeRole(t.env, "project", "merge", VALID);
    const target = resolveRoleTarget(t.env, "merge", "project");
    const draft = setDraftField(loadEditDraft(t.env, target), "description", "my description").draft;
    const external = VALID + externalSuffix;
    writeRaw(path, external);
    const outcome = await submitDraftPlan(draft, { currentEnv: t.env });
    expect(outcome.ok).toBe(false);
    if (outcome.ok || !outcome.conflict?.currentRaw) throw new Error("expected conflict");
    const conflicted = markDraftConflict(draft, {
      currentRaw: outcome.conflict.currentRaw,
      currentVersion: outcome.conflict.currentVersion,
      reason: outcome.error.message,
    });
    return { path, draft: conflicted, external };
  }

  it("views read-only differences and reloads disk while preserving draft field edits", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const { draft, external } = await conflicted(t, "# external comment\n");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        "View baseline / disk / draft differences",
        "Back to editor",
        "Reload disk and review my changes",
      );
      const result = await showConflictRecovery({ ctx: ctx as any, draft, error: new Error("version changed") });
      expect(result.action).toBe("reloaded");
      if (result.action !== "reloaded") return;
      expect(result.draft.base?.raw).toBe(external);
      expect(result.draft.fields.description).toBe("my description");
      expect(result.draft.dirtyFields).toContain("description");
      expect(result.draft.conflict).toBeUndefined();
      expect(ctx._calls.select.some((call: any) => call.title.includes("conflict review"))).toBe(true);

      const candidate = (await import("../src/forge/pool/role-draft.js")).renderDraftCandidate(result.draft).content;
      expect(candidate).toContain("my description");
      expect(candidate).toContain("# external comment");
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("discards an existing-role conflict using the edit option label without looping", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const { path, draft, external } = await conflicted(t, "# external comment\n");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", "Discard my draft and reload");
      const result = await showConflictRecovery({ ctx: ctx as any, draft, error: new Error("version changed") });
      expect(result.action).toBe("discard");
      expect(ctx._calls.select.length).toBe(1);
      expect(readRole(path)).toBe(external);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("supports valid manual merge and keeps invalid merged text for repair without writing", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const { draft, external } = await conflicted(t, "# external\n");
      const validCtx = createScriptedCtx({ env: t.env });
      const merged = external.replace("base role", "my description");
      validCtx.answer("select", "Manual merge (base is latest disk)", "Manual merge (base is latest disk)");
      validCtx.answer("editor", merged, external);
      const first = await showConflictRecovery({ ctx: validCtx as any, draft, error: new Error("version") });
      expect(first.action).toBe("merged");
      if (first.action === "merged") {
        expect(first.draft.rawEdit?.valid).toBe(true);
        expect(first.draft.rawEdit?.text).toBe(merged);
        expect(first.draft.base?.raw).toBe(external);
      }

      const invalidCtx = createScriptedCtx({ env: t.env });
      invalidCtx.answer("select", "Manual merge (base is latest disk)", "Manual merge (base is latest disk)");
      invalidCtx.answer("editor", "---\ndescription: [broken\n---\n", "---\ndescription: [broken\n---\n");
      const second = await showConflictRecovery({ ctx: invalidCtx as any, draft, error: new Error("version") });
      expect(second.action).toBe("merged");
      if (second.action === "merged") expect(second.draft.rawEdit?.valid).toBe(false);
      expect(invalidCtx._calls.notify.some((n: any) => /errors/i.test(n.message))).toBe(true);
      expect(readRole(rolePath(t.env, "project", "merge"))).toBe(external);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });

  it("handles create conflict with open-existing, back, compare and discard choices", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedPlansForTests();
      const path = writeRole(t.env, "project", "seed", VALID);
      const draft = createNewRoleDraft(t.env, "project", "openme");
      draft.fields.description = "mine";
      const external = "---\ndescription: theirs\n---\n\nT\n";
      writeRaw(rolePath(t.env, "project", "openme"), external);
      const outcome = await submitDraftPlan(draft, { currentEnv: t.env });
      expect(outcome.ok).toBe(false);

      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", "Open existing role copy");
      const opened = await showConflictRecovery({
        ctx: ctx as any,
        draft,
        error: outcome.error,
        conflict: outcome.ok ? undefined : outcome.conflict,
      });
      expect(opened.action).toBe("open-existing");
      if (opened.action === "open-existing") {
        expect(opened.target.path).toBe(rolePath(t.env, "project", "openme"));
        expect(opened.target.exists).toBe(true);
      }

      const backCtx = createScriptedCtx({ env: t.env });
      backCtx.answer("select", "Return to editor (change name or fields)");
      expect((await showConflictRecovery({ ctx: backCtx as any, draft, error: new Error("exists") })).action).toBe("back");

      const discardCtx = createScriptedCtx({ env: t.env });
      discardCtx.answer("select", "Discard draft and reload");
      expect((await showConflictRecovery({ ctx: discardCtx as any, draft: markDraftConflict(draft, { currentRaw: external, reason: "exists" }), error: new Error("exists") })).action).toBe("discard");

      // View-differences loops back to menu then discard.
      const compareCtx = createScriptedCtx({ env: t.env });
      compareCtx.answer("select", "View differences", "Back to editor", "Discard draft and reload");
      expect((await showConflictRecovery({ ctx: compareCtx as any, draft, error: new Error("exists") })).action).toBe("discard");
      expect(compareCtx._calls.select.some((c: any) => c.title.includes("conflict review"))).toBe(true);
    } finally {
      t.cleanup();
      resetSubmittedPlansForTests();
    }
  });
});

describe("file operations: enable/disable/delete/reset", () => {
  it("disables and re-enables a custom copy with structured YAML updates preserving bytes", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const raw = "---\n# comment keep\ndescription: custom\ntools: read, grep\nenabled: true\nunknown_field: keep\n---\n\nBody enabled: false\n";
      const path = writeRole(t.env, "project", "custom", raw);
      const target = resolveRoleTarget(t.env, "custom", "project");
      const disable = await prepareEnableDisablePlan({ env: t.env, target, enabled: false });
      expect(disable.plan?.operation).toBe("disable");
      expect(disable.plan?.action).toBe("update");
      const disabledOutcome = await submitFilePlan(disable.plan!);
      expect(disabledOutcome.ok).toBe(true);
      const disabledContent = readRole(path);
      expect(disabledContent).toContain("enabled: false");
      expect(disabledContent).toContain("# comment keep");
      expect(disabledContent).toContain("unknown_field: keep");
      expect(disabledContent).toContain("Body enabled: false");

      const disabledTarget = resolveRoleTarget(t.env, "custom", "project");
      const already = await prepareEnableDisablePlan({ env: t.env, target: disabledTarget, enabled: false });
      expect(already.noop).toBe(true);

      const enable = await prepareEnableDisablePlan({ env: t.env, target: disabledTarget, enabled: true });
      expect(enable.plan?.action).toBe("update");
      const enabledOutcome = await submitFilePlan(enable.plan!);
      expect(enabledOutcome.ok).toBe(true);
      const enabledContent = readRole(path);
      expect(enabledContent).toContain("enabled: true");
      expect(enabledContent).toContain("unknown_field: keep");
      expect(enabledContent).toContain("Body enabled: false");
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("creates a pure disabled Built-in stub exclusively and enabling deletes it to restore Built-in", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const planResult = await prepareBuiltinDisablePlan({
        env: t.env,
        roleName: "Explore",
        scope: "project",
      });
      expect(planResult.plan?.action).toBe("create-stub");
      expect(planResult.plan?.content).toBe("---\nenabled: false\n---\n");
      const path = rolePath(t.env, "project", "Explore");
      expect(existsSync(path)).toBe(false);
      const created = await submitFilePlan(planResult.plan!);
      expect(created.ok).toBe(true);
      expect(existsSync(path)).toBe(true);
      if (created.ok) {
        expect(created.receipt.targetStatus).toBe("disabled");
        expect(created.receipt.file.status).toBe("saved");
      }

      const stubTarget = resolveRoleTarget(t.env, "Explore", "project");
      const enable = await prepareEnableDisablePlan({ env: t.env, target: stubTarget, enabled: true });
      expect(enable.plan?.action).toBe("delete");
      const enabled = await submitFilePlan(enable.plan!);
      expect(enabled.ok).toBe(true);
      expect(existsSync(path)).toBe(false);
      if (enabled.ok) {
        expect(enabled.receipt.file.status).toBe("deleted");
        expect(enabled.receipt.targetStatus).toBe("deleted");
        expect(enabled.receipt.effective.source).toBe("builtin");
      }
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("rejects a create-stub when a concurrent file appears and preserves the existing file", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const planResult = await prepareBuiltinDisablePlan({ env: t.env, roleName: "Explore", scope: "global" });
      const path = rolePath(t.env, "global", "Explore");
      const external = "---\ndescription: appeared\nenabled: true\n---\n\nX\n";
      writeRaw(path, external);
      const outcome = await submitFilePlan(planResult.plan!);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.conflict?.code).toBe("exists");
      expect(readRole(path)).toBe(external);
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("does not delete a disabled Built-in override that still has user fields/body", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const raw = "---\ndescription: custom explore\ntools: read\nenabled: false\n---\n\nCustom prompt\n";
      writeRole(t.env, "global", "Explore", raw);
      const target = resolveRoleTarget(t.env, "Explore", "global");
      const plan = await prepareEnableDisablePlan({ env: t.env, target, enabled: true });
      expect(plan.plan?.action).toBe("update");
      const outcome = await submitFilePlan(plan.plan!);
      expect(outcome.ok).toBe(true);
      expect(readRole(rolePath(t.env, "global", "Explore"))).toContain("Custom prompt");
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("deduplicates identical file plans, removes failed plans from cache, and honors preview cancel/stale env", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const raw = "---\ndescription: retry\ntools: read\nenabled: true\n---\n\nB\n";
      const path = writeRole(t.env, "project", "retry", raw);
      const target = resolveRoleTarget(t.env, "retry", "project");

      // Preview cancel writes nothing.
      const disable = await prepareEnableDisablePlan({ env: t.env, target, enabled: false });
      const cancelCtx = createScriptedCtx({ env: t.env });
      cancelCtx.answer("select", "Back to editor");
      expect(await previewAndSubmitFilePlan({ ctx: cancelCtx as any, plan: disable.plan!, currentEnv: () => t.env })).toBeUndefined();
      expect(readRole(path)).toBe(raw);

      // Context mismatch blocks write.
      const mismatchEnv = { ...t.env, cwd: `${t.env.cwd}-other` };
      const direct = await submitFilePlan(disable.plan!, { currentEnv: mismatchEnv });
      expect(direct.ok).toBe(false);
      expect(readRole(path)).toBe(raw);

      // External modification causes conflict failure; failure entry is evicted.
      const modified = raw + "external\n";
      writeRaw(path, modified);
      const failed = await submitFilePlan(disable.plan!);
      expect(failed.ok).toBe(false);
      if (!failed.ok) expect(failed.conflict?.code).toBe("version-conflict");
      expect(readRole(path)).toBe(modified);
      // Restore original; same plan can retry and succeed once failure was evicted.
      writeRaw(path, raw);
      const retried = await submitFilePlan(disable.plan!);
      expect(retried.ok).toBe(true);
      if (retried.ok) expect(retried.receipt.file.status).toBe("saved");
      const after = readRole(path);
      expect(after).toContain("enabled: false");

      // A duplicate submit of the successful plan is cached and performs no extra write.
      writeRaw(path, modified);
      const duplicate = await submitFilePlan(disable.plan!);
      expect(duplicate).toBe(retried);
      expect(readRole(path)).toBe(modified);
      void after;
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("prints preview and submits file plan through previewAndSubmitFilePlan", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const raw = "---\ndescription: through preview\ntools: read\nenabled: true\n---\n";
      writeRole(t.env, "project", "preview", raw);
      const target = resolveRoleTarget(t.env, "preview", "project");
      const plan = await prepareEnableDisablePlan({ env: t.env, target, enabled: false });
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", "Confirm save");
      const outcome = await previewAndSubmitFilePlan({
        ctx: ctx as any,
        plan: plan.plan!,
        currentEnv: () => t.env,
      });
      expect(outcome?.ok).toBe(true);
      expect(readRole(rolePath(t.env, "project", "preview"))).toContain("enabled: false");
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("deletes only the selected copy, reports fallback effective source, and validates builtin/reset/untrusted guards", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const projectRaw = "---\ndescription: project copy\ntools: read\nenabled: true\n---\n\nP\n";
      const globalRaw = "---\ndescription: global copy\ntools: read, grep\nenabled: true\n---\n\nG\n";
      const projectPath = writeRole(t.env, "project", "dual", projectRaw);
      const globalPath = writeRole(t.env, "global", "dual", globalRaw);
      const target = resolveRoleTarget(t.env, "dual", "project");

      const resetPlan = await prepareDeleteResetPlan({ env: t.env, target, operation: "reset" });
      expect(resetPlan.error).toMatch(/Built-in/i);

      const deletePlan = await prepareDeleteResetPlan({ env: t.env, target, operation: "delete" });
      expect(deletePlan.plan?.action).toBe("delete");
      expect(deletePlan.plan?.preview.warnings?.[0]).toMatch(/custom/i);
      const outcome = await submitFilePlan(deletePlan.plan!);
      expect(outcome.ok).toBe(true);
      expect(existsSync(projectPath)).toBe(false);
      expect(readRole(globalPath)).toBe(globalRaw);
      if (outcome.ok) {
        expect(outcome.receipt.file.status).toBe("deleted");
        expect(outcome.receipt.targetStatus).toBe("deleted");
        expect(outcome.receipt.effective.source).toBe("global");
        expect(outcome.receipt.effective.path).toBe(globalPath);
      }

      const untrustedEnv = { ...t.env, projectTrusted: false };
      const otherPath = writeRole(t.env, "project", "guarded", projectRaw);
      const guardedTarget = resolveRoleTarget(t.env, "guarded", "project");
      const guardedDelete = await prepareDeleteResetPlan({ env: untrustedEnv, target: guardedTarget, operation: "delete" });
      expect(guardedDelete.error).toMatch(/not trusted/i);
      const guardedEnable = await prepareEnableDisablePlan({ env: untrustedEnv, target: guardedTarget, enabled: false });
      expect(guardedEnable.error).toMatch(/not trusted/i);
      expect(readRole(otherPath)).toBe(projectRaw);

      const builtinTarget = resolveRoleTarget(t.env, "Explore", "builtin");
      const builtinDelete = await prepareDeleteResetPlan({ env: t.env, target: builtinTarget, operation: "delete" });
      expect(builtinDelete.error).toMatch(/cannot be deleted directly/i);
      const builtinEnable = await prepareEnableDisablePlan({ env: t.env, target: builtinTarget, enabled: true });
      expect(builtinEnable.noop).toBe(true);
      const builtinDisable = await prepareEnableDisablePlan({ env: t.env, target: builtinTarget, enabled: false });
      expect(builtinDisable.error).toMatch(/Choose a Project or Global copy target/i);

      const untrustedStub = await prepareBuiltinDisablePlan({
        env: untrustedEnv,
        roleName: "Explore",
        scope: "project",
      });
      expect(untrustedStub.error).toMatch(/not trusted/i);
      expect(existsSync(rolePath(untrustedEnv, "project", "Explore"))).toBe(false);

      writeRole(t.env, "global", "Explore", "---\ndescription: disabled override\nenabled: false\n---\n\nKeep\n");
      const existingOverride = await prepareBuiltinDisablePlan({
        env: t.env,
        roleName: "Explore",
        scope: "global",
      });
      expect(existingOverride.error).toMatch(/already disabled/i);

      const unknownBuiltin = await prepareBuiltinDisablePlan({
        env: t.env,
        roleName: "NoSuchBuiltin",
        scope: "project",
      });
      expect(unknownBuiltin.error).toMatch(/not found/i);
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });

  it("resets a builtin override with reset receipt and reports builtin effective source", async () => {
    const t = makeRoleTestEnv();
    try {
      resetSubmittedFilePlansForTests();
      const raw = "---\ndescription: override\ntools: read\nenabled: true\n---\n\nO\n";
      const path = writeRole(t.env, "project", "Explore", raw);
      const target = resolveRoleTarget(t.env, "Explore", "project");
      const plan = await prepareDeleteResetPlan({ env: t.env, target, operation: "reset" });
      expect(plan.plan?.operation).toBe("reset");
      expect(plan.plan?.preview.warnings).toEqual([]);
      const outcome = await submitFilePlan(plan.plan!);
      expect(outcome.ok).toBe(true);
      expect(existsSync(path)).toBe(false);
      if (outcome.ok) {
        expect(outcome.receipt.operation).toBe("reset");
        expect(outcome.receipt.effective.source).toBe("builtin");
        expect(outcome.receipt.file.version).toBe(sha256(raw));
      }
    } finally {
      t.cleanup();
      resetSubmittedFilePlansForTests();
    }
  });
});
