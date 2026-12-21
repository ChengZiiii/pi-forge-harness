import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import {
  CONFIG_OPTION,
  buildConfigOptionEntries,
  buildConfigOptions,
  configHeaderLines,
  isShortHeaderTerminal,
  isShortTerminal,
  permissionLabel,
  runNewRoleFlow,
  runRoleConfigurator,
  toolsLabel,
} from "../src/ui/role-config-ui.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import {
  createEditRoleDraft,
  discardDraftRawEdit,
  evaluateDraft,
  setDraftField,
  setDraftRawEdit,
} from "../src/forge/pool/role-draft.js";
import {
  buildRoleEffectiveViews,
} from "../src/forge/pool/role-effective.js";
import {
  RolePreviewStaleError,
  previewAndSubmitDraft,
} from "../src/ui/role-operations.js";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import { readRoleFile } from "../src/forge/pool/role-store.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  readRole,
  rolePath,
  sha256,
  writeRole,
} from "./role-test-helpers.js";

const EXISTING = [
  "---",
  "description: original",
  "tools: read",
  "custom_field:",
  "  nested: true",
  "prompt_mode: append",
  "---",
  "",
  "Line body",
  "",
].join("\n");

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

describe("configuration page header and options", () => {
  it("shows identity, selected copy, effective source, capabilities and diagnostics", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "worker", "---\ndescription: project wins\ntools: read, grep\n---\n\nP\n");
      writeRole(t.env, "global", "worker", EXISTING);
      const target = resolveRoleTarget(t.env, "worker", "global");
      const disk = await readRoleFile(t.env, target);
      const doc = parseRoleDocument(disk.raw);
      expect(doc.valid).toBe(true);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, doc, { operation: "edit" });
      const evaluation = evaluateDraft(draft);
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const selected = views.find((view) => view.target.key === target.key)!;
      const active = views.find((view) => view.active && view.target.roleName === "worker")!;
      const header = configHeaderLines(draft, evaluation, selected, active).join("\n");
      expect(header).toContain("Role configuration — worker");
      expect(header).toContain("Editing: Global");
      expect(header).toMatch(/Selected copy: (shadowed|active)/);
      expect(header).toContain("Effective source: Project");
      expect(header).toContain("Model: inherit (parent)");
      expect(header).toContain("Thinking: inherit");
      expect(header).toContain("Permissions:");
      expect(header).toContain("Advanced Markdown: not used");
      expect(header).toContain("Modified: no");

      const compactHeader = configHeaderLines(draft, evaluation, selected, active, true).join("\n");
      expect(compactHeader).toContain("Role configuration — worker");
      expect(compactHeader).toContain("Editing: Global");
      expect(compactHeader).toMatch(/Selected: (shadowed|active)/);
      expect(compactHeader).toContain("Effective: Project");
      expect(compactHeader).toContain("Model: inherit (parent) — inherit");
      expect(compactHeader).toContain("Thinking: inherit — inherit");
      expect(compactHeader).toMatch(/Perms: tools .*→/);
      expect(compactHeader).toContain("Advanced Markdown: not used");
      expect(compactHeader).not.toContain(target.path!);
      expect(compactHeader.split("\n").length).toBeLessThanOrEqual(10);

      const options = buildConfigOptions(draft, evaluation, true);
      expect(options[0]).toBe(`${CONFIG_OPTION.name}: worker`);
      expect(options[1]).toBe(`${CONFIG_OPTION.description}: ${"original"}`);
      expect(options.some((option) => option.startsWith(CONFIG_OPTION.tools))).toBe(true);
      expect(options).toContain(`${CONFIG_OPTION.toggle}: Disable selected copy`);
      expect(options).toContain(CONFIG_OPTION.deleteReset);
      expect(options.at(-1)).toBe(CONFIG_OPTION.back);

      const dirty = setDraftField(draft, "description", "changed: has # value", {}).draft;
      const dirtyEval = evaluateDraft(dirty);
      const dirtyHeader = configHeaderLines(dirty, dirtyEval, selected, active).join("\n");
      expect(dirtyHeader).toContain("Modified: yes");
      expect(buildConfigOptions(dirty, dirtyEval, false)).toContain(`${CONFIG_OPTION.toggle}: Enable selected copy`);

      const invalidRaw = setDraftRawEdit(draft, "---\ndescription: [broken\n---\n", {});
      expect(invalidRaw.accepted).toBe(false);
      const invalidEval = evaluateDraft(invalidRaw.draft);
      const invalidHeader = configHeaderLines(invalidRaw.draft, invalidEval, selected, active).join("\n");
      expect(invalidHeader).toContain("Advanced Markdown: INVALID");
      expect(invalidHeader).toContain("BLOCKING ERRORS".length ? "Errors (" : "");
      const invalidOptions = buildConfigOptions(invalidRaw.draft, invalidEval, true);
      expect(invalidOptions.find((option) => option.startsWith(CONFIG_OPTION.advanced))).toMatch(/INVALID/);
      expect(invalidOptions.find((option) => option.startsWith(CONFIG_OPTION.preview))).toMatch(/blocked/);
      const discarded = discardDraftRawEdit(invalidRaw.draft);
      expect(discarded.rawEdit).toBeUndefined();
      expect(discarded.fields.description).toBe("original");

      const newDraft = createEditRoleDraft(t.env, { ...target, exists: false }, doc, { operation: "edit" });
      void newDraft;
    } finally {
      t.cleanup();
    }
  });

  it("fits a 60x24 terminal header and options on screen and maps compact labels back to actions", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(
        t.env,
        "project",
        "long-role",
        "---\ndescription: 很长的中文角色描述用于窄终端和布局宽度验证\nmodel: very-long-provider-name/very-long-model-identifier-for-layout-check\ntools: read\n---\n\nLong role body.\n",
      );
      const target = resolveRoleTarget(t.env, "long-role", "project");
      const disk = await readRoleFile(t.env, target);
      const doc = parseRoleDocument(disk.raw);
      expect(doc.valid).toBe(true);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, doc, { operation: "edit" });
      const evaluation = evaluateDraft(draft);
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const selected = views.find((view) => view.target.key === target.key)!;
      const active = views.find((view) => view.active && view.target.roleName === "long-role")!;
      const dims = { columns: 60, rows: 24 };
      expect(isShortTerminal(dims)).toBe(true);

      const header = configHeaderLines(draft, evaluation, selected, active, true, dims);
      expect(header).toHaveLength(3);
      expect(header.join("\n")).toMatch(/Err(?:ors)?: 1|Warn(?:ings)?: 1/);
      for (const line of header) expect(visibleWidth(line)).toBeLessThanOrEqual(56);

      const entries = buildConfigOptionEntries(draft, evaluation, true, { compact: true, maxWidth: 54 });
      expect(entries.every((entry) => !entry.label.includes("\n") && visibleWidth(entry.label) <= 54)).toBe(true);
      expect(new Set(entries.map((entry) => entry.label)).size).toBe(entries.length);
      expect(entries.find((entry) => entry.key === CONFIG_OPTION.model)?.label).toContain("…");

      const original = Object.getOwnPropertyDescriptors(process.stdout);
      Object.defineProperties(process.stdout, {
        isTTY: { value: true, configurable: true },
        columns: { value: 60, configurable: true },
        rows: { value: 24, configurable: true },
      });
      try {
        const ctx = createScriptedCtx({ env: t.env });
        ctx.answer("select", (_title: string, options: string[]) => options.find((option) => option === "Back") ?? options[0]);
        const result = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
        expect(result).toEqual({ action: "back" });
        expect(ctx._calls.select).toHaveLength(1);
        expect(ctx._calls.select[0]?.options).toContain("Back");
        expect(ctx._calls.select[0]?.options.join("\n")).not.toContain("Identity · Name");
      } finally {
        for (const key of ["isTTY", "columns", "rows"] as const) delete (process.stdout as unknown as Record<string, unknown>)[key];
        Object.defineProperties(process.stdout, original);
      }
    } finally {
      t.cleanup();
    }
  });

  it("uses a compact header on a 100x36 viewport so selector options and hints still fit", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(
        t.env,
        "project",
        "long-role",
        "---\ndescription: 很长的中文角色描述用于常规窗口高度验证\nmodel: very-long-provider-name/very-long-model-identifier-for-layout-check\ntools: read\n---\n\nLong role body.\n",
      );
      const target = resolveRoleTarget(t.env, "long-role", "project");
      const disk = await readRoleFile(t.env, target);
      const doc = parseRoleDocument(disk.raw);
      expect(doc.valid).toBe(true);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, doc, { operation: "edit" });
      const evaluation = evaluateDraft(draft);
      const views = await buildRoleEffectiveViews(t.env, undefined);
      const selected = views.find((view) => view.target.key === target.key)!;
      const active = views.find((view) => view.active && view.target.roleName === "long-role")!;
      const dims = { columns: 100, rows: 36 };
      expect(isShortTerminal(dims)).toBe(false);
      expect(isShortHeaderTerminal(dims)).toBe(true);
      const header = configHeaderLines(draft, evaluation, selected, active, true, dims);
      expect(header).toHaveLength(3);
      for (const line of header) expect(visibleWidth(line)).toBeLessThanOrEqual(96);

      const original = Object.getOwnPropertyDescriptors(process.stdout);
      Object.defineProperties(process.stdout, {
        isTTY: { value: true, configurable: true },
        columns: { value: 100, configurable: true },
        rows: { value: 36, configurable: true },
      });
      try {
        const ctx = createScriptedCtx({ env: t.env });
        ctx.answer("select", (_title: string, options: string[]) => options.find((option) => option === "Back") ?? options[0]);
        const result = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
        expect(result).toEqual({ action: "back" });
        const title = ctx._calls.select[0]?.title ?? "";
        const options = ctx._calls.select[0]?.options ?? [];
        expect(title.split("\n")).toHaveLength(3);
        expect(options.some((option) => option.startsWith(`${CONFIG_OPTION.model}:`))).toBe(true);
        expect(options).toContain(CONFIG_OPTION.back);
      } finally {
        for (const key of ["isTTY", "columns", "rows"] as const) delete (process.stdout as unknown as Record<string, unknown>)[key];
        Object.defineProperties(process.stdout, original);
      }
    } finally {
      t.cleanup();
    }
  });

  it("labels tools and permissions without claiming expanded semantics", () => {
    expect(toolsLabel({ mode: "default", names: [] })).toMatch(/default/i);
    expect(toolsLabel({ mode: "none", names: [] })).toBe("none");
    expect(toolsLabel({ mode: "selected", names: ["read", "grep"] })).toBe("read, grep");
    expect(permissionLabel({ mode: "inherit", names: [] })).toBe("inherit");
    expect(permissionLabel({ mode: "disabled", names: [] })).toBe("disabled (false)");
    expect(permissionLabel({ mode: "selected", names: ["a", "b"] })).toBe("a, b");
  });
});

describe("guided new-role flow", () => {
  it("re-prompts invalid fields, lets Esc return to the previous step and writes nothing until confirm", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer(
        "input",
        "bad name",
        "ok-name",
        "",
        "A valid description",
      );
      const result = await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => t.env });
      expect(result).toEqual({});
      expect(ctx._calls.input.map((call) => call.title)).toEqual([
        expect.stringContaining("New role name"),
        expect.stringContaining("New role name"),
        expect.stringContaining("Description"),
        expect.stringContaining("Description"),
      ]);
      expect(ctx._calls.notify.some((n) => /New role names must use ASCII|Role name/i.test(n.message))).toBe(true);
      expect(ctx._calls.notify.some((n) => /Description is required/i.test(n.message))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "ok-name"))).toBe(false);
      expect(existsSync(rolePath(t.env, "project", "bad name"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("blocks a case-insensitive same-scope name immediately and reports cross-scope copies", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "Taken", "---\ndescription: existing project\n---\n\nExisting\n");
      writeRole(t.env, "global", "Shared", "---\ndescription: existing global\n---\n\nGlobal\n");
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "taken", "Shared", "Shared description");
      expect(await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => t.env })).toEqual({});
      expect(ctx._calls.input.map((call) => call.title)).toEqual([
        expect.stringContaining("New role name"),
        expect.stringContaining("New role name"),
        expect.stringContaining("Description"),
      ]);
      expect(ctx._calls.notify.some((n) => /already exists/i.test(n.message) && /Project/i.test(n.message))).toBe(true);
      expect(ctx._calls.notify.some((n) => /also exists in Global scope/i.test(n.message))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "shared"))).toBe(false);
      expect(readRole(rolePath(t.env, "project", "taken"))).toContain("existing project");
    } finally {
      t.cleanup();
    }
  });

  it("Esc on description returns to name, Esc on name cancels with zero writes", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "first-name", undefined, "second-name", "good desc");
      expect(await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => t.env })).toEqual({});
      expect(ctx._calls.input.length).toBe(4);
      expect(ctx._calls.input[2]?.prefill).toBe("first-name");
      expect(existsSync(rolePath(t.env, "project", "first-name"))).toBe(false);
      expect(existsSync(rolePath(t.env, "project", "second-name"))).toBe(false);

      const cancel = createScriptedCtx({ env: t.env });
      cancel.answer("select", pick("Create role — choose scope", "Project"));
      cancel.answer("input", undefined);
      expect(await runNewRoleFlow(cancel as any, undefined, { resolveEnv: () => t.env })).toEqual({});
      expect(cancel._calls.input.length).toBe(1);
      expect(cancel._calls.input[0]?.title).toMatch(/New role name/);
    } finally {
      t.cleanup();
    }
  });

  it("keeps a confirmed name when returning from description and submitting empty", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "keep-name", undefined, "", "good desc");
      expect(await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => t.env })).toEqual({});
      expect(ctx._calls.input.length).toBe(4);
      expect(ctx._calls.input[2]?.title).toMatch(/current "keep-name"/);
      expect(ctx._calls.input[2]?.prefill).toBe("keep-name");
      expect(ctx._calls.select.some((call) => /Role configuration — keep-name/.test(call.title))).toBe(true);
      expect(existsSync(rolePath(t.env, "project", "keep-name"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it("offers only Global when project is untrusted and refuses initial project scope", async () => {
    const t = makeRoleTestEnv();
    try {
      const untrusted = { ...t.env, projectTrusted: false };
      const ctx = createScriptedCtx({ env: untrusted });
      ctx.answer(
        "select",
        (title: string, options: string[]) => {
          expect(title).toMatch(/Project is not trusted/i);
          expect(options.some((option) => option.startsWith("Project"))).toBe(false);
          return options.find((option) => option.startsWith("Global"))!;
        },
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "global-new", "desc");
      expect(await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => untrusted })).toEqual({});
      expect(existsSync(rolePath(t.env, "global", "global-new"))).toBe(false);

      const refused = createScriptedCtx({ env: untrusted });
      expect(
        await runNewRoleFlow(refused as any, undefined, { resolveEnv: () => untrusted, initialScope: "project" }),
      ).toEqual({});
      expect(refused._calls.select.length).toBe(0);
      expect(refused._calls.input.length).toBe(0);
      expect(refused._calls.notify.some((n) => /not trusted/i.test(n.message))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("saves a new role with safe YAML values, read-only preset, maxTurns zero and supports receipt re-entry", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.maxTurns),
        configPick(CONFIG_OPTION.readOnlyPreset),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Continue editing saved role"),
        configPick(CONFIG_OPTION.back),
      );
      ctx.answer(
        "input",
        "flow-role",
        "初始描述: 含 # 与 \"引号\"",
        "Updated: 描述 #1 \"quoted\"",
        "0",
      );
      const result = await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => t.env });
      expect(result).toEqual({});
      const path = rolePath(t.env, "project", "flow-role");
      expect(existsSync(path)).toBe(true);
      const raw = readRole(path);
      expect(raw).toContain("flow-role".length ? "prompt_mode: replace" : "");
      const doc = parseRoleDocument(raw);
      expect(doc.valid).toBe(true);
      expect(doc.data.description).toBe("Updated: 描述 #1 \"quoted\"");
      expect(doc.data.max_turns).toBe(0);
      expect(doc.data.prompt_mode).toBe("replace");
      const toolsData = doc.data.tools;
      expect(Array.isArray(toolsData) ? toolsData : String(toolsData).split(/,\s*/)).toEqual(["read", "grep"]);
      expect(doc.data.extensions).toBe(false);
      expect(raw).not.toContain("tools: all");
      // Receipt re-entry reloaded the saved file and Back returned without extra writes.
      expect(
        ctx._calls.notify.some((n) => /read-only preset/i.test(n.message)),
      ).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("preview cancel returns to the same draft and leaving discards without writing", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        pick("Create role — choose scope", "Project"),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Back to editor"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "cancel-new", "desc");
      expect(await runNewRoleFlow(ctx as any, undefined, { resolveEnv: () => t.env })).toEqual({});
      expect(ctx._calls.select[2]?.title).toContain("Preview — confirm before save");
      expect(existsSync(rolePath(t.env, "project", "cancel-new"))).toBe(false);
    } finally {
      t.cleanup();
    }
  });
});

describe("existing-role configuration controller", () => {
  it("dirty Esc protocol keeps the draft by default, can preview/save, and preserves unknown fields and body", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "existing", EXISTING);
      const before = sha256(readRole(path));
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Back to editor"),
        (title: string, options: string[]) => {
          expect(title).toContain("Role configuration — existing");
          const back = options.find((option) => option === CONFIG_OPTION.back)!;
          void back;
          return undefined; // Esc on dirty config page
        },
        pick("Unsaved changes", "Continue editing"),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "changed description");
      const target = resolveRoleTarget(t.env, "existing", "global");
      const disk = await readRoleFile(t.env, target);
      const doc = parseRoleDocument(disk.raw);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, doc, { operation: "edit" });
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "back" });
      const after = readRole(path);
      expect(sha256(after)).not.toBe(before);
      const parsed = parseRoleDocument(after);
      expect(parsed.valid).toBe(true);
      expect(parsed.data.description).toBe("changed description");
      expect(parsed.data.custom_field).toEqual({ nested: true });
      expect(parsed.data.prompt_mode).toBe("append");
      expect(after).toContain("Line body");
    } finally {
      t.cleanup();
    }
  });

  it("default dirty protocol preserves the draft and explicit discard writes nothing", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "keep", EXISTING);
      const before = readRole(path);
      const target = resolveRoleTarget(t.env, "keep", "global");
      const disk = await readRoleFile(t.env, target);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, parseRoleDocument(disk.raw), {
        operation: "edit",
      });

      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.description),
        (title: string) => {
          expect(title).toContain("Role configuration — keep");
          return undefined;
        },
        pick("Unsaved changes", "Continue editing"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "will be discarded");
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "discard" });
      expect(readRole(path)).toBe(before);
      // A continued draft kept the edited value: the second Esc menu still saw dirty state.
      expect(ctx._calls.select.filter((call) => call.title.includes("Unsaved changes")).length).toBe(2);
    } finally {
      t.cleanup();
    }
  });

  it("re-prompts invalid description/maxTurns, edits tools/extensions/skills/prompt mode, and blocks structured edits on invalid Markdown until discarded", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "existing", EXISTING);
      const target = resolveRoleTarget(t.env, "existing", "global");
      const disk = await readRoleFile(t.env, target);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, parseRoleDocument(disk.raw), {
        operation: "edit",
      });
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.maxTurns),
        configPick(CONFIG_OPTION.promptMode),
        pick("Prompt mode", "append"),
        configPick(CONFIG_OPTION.tools),
        pick("Permissions · Tools", "read"),
        configPick(CONFIG_OPTION.extensions),
        pick("Permissions · External Extensions", "○ None (disable external extensions)"),
        configPick(CONFIG_OPTION.skills),
        pick("Permissions · Skills", "Inherit"),
        configPick(CONFIG_OPTION.advanced),
        pick("Advanced · Raw Markdown", "Edit raw Markdown"),
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.advanced),
        pick("Advanced · Raw Markdown — INVALID", "Discard raw Markdown edit"),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "", "desc one", "-1", "abc", "0");
      ctx.answer("editor", "---\ndescription: [broken\n---\n");
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "back" });
      const raw = readRole(path);
      const parsed = parseRoleDocument(raw);
      expect(parsed.valid).toBe(true);
      expect(parsed.data.description).toBe("desc one");
      expect(parsed.data.max_turns).toBe(0);
      expect(parsed.data.prompt_mode).toBe("append");
      expect(parsed.data.tools).toBe("read");
      expect(parsed.data.extensions).toBe(false);
      expect(parsed.data.custom_field).toEqual({ nested: true });
      expect(raw).toContain("Line body");
      expect(
        ctx._calls.notify.some((n) => /Advanced Markdown has errors/i.test(n.message)),
      ).toBe(true);
      expect(ctx._calls.notify.some((n) => /Invalid Markdown retained/i.test(n.message))).toBe(true);
      expect(ctx._calls.notify.some((n) => /non-negative integer/i.test(n.message))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("accepts valid advanced Markdown into the same draft and applies later structured edits onto it", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "mdrole", EXISTING);
      const target = resolveRoleTarget(t.env, "mdrole", "global");
      const disk = await readRoleFile(t.env, target);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, parseRoleDocument(disk.raw), {
        operation: "edit",
      });
      const mdText = "---\ndescription: from markdown\ntools: read, grep\nprompt_mode: replace\n---\n\nMD Body\n";
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.advanced),
        pick("Advanced · Raw Markdown", "Edit raw Markdown"),
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Confirm save"),
        pick("Operation:", "Back to Role Pool"),
      );
      ctx.answer("input", "structured after markdown");
      ctx.answer("editor", mdText);
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "back" });
      const raw = readRole(path);
      const parsed = parseRoleDocument(raw);
      expect(parsed.data.description).toBe("structured after markdown");
      expect(parsed.data.tools).toBe("read, grep");
      expect(raw).toContain("MD Body");
      expect(ctx._calls.notify.some((n) => /Advanced Markdown accepted/i.test(n.message))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  it("invalid preview submission is blocked client-side and leaves disk untouched", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "blocked", EXISTING);
      const target = resolveRoleTarget(t.env, "blocked", "global");
      const disk = await readRoleFile(t.env, target);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, parseRoleDocument(disk.raw), {
        operation: "edit",
      });
      // Force an invalid view state via an invalid model ref accepted? Use raw invalid draft.
      const broken = setDraftRawEdit(draft, "---\ndescription: [broken\n---\n", {}).draft;
      const before = readRole(path);
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.preview),
        pick("Preview — confirm before save", "Back to editor"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      const exit = await runRoleConfigurator(ctx as any, broken, undefined, { resolveEnv: () => t.env });
      expect(exit).toEqual({ action: "discard" });
      expect(readRole(path)).toBe(before);
      const previewCall = ctx._calls.select.find((call) => call.title.includes("Preview — confirm before save"));
      expect(previewCall).toBeTruthy();
      expect(previewCall!.options).toEqual(["Back to editor"]);
    } finally {
      t.cleanup();
    }
  });

  it("rejects a confirmation when the host context goes stale before submit", async () => {
    const t = makeRoleTestEnv();
    try {
      const path = writeRole(t.env, "global", "stale", EXISTING);
      const before = readRole(path);
      let current = t.env;
      const target = resolveRoleTarget(t.env, "stale", "global");
      const disk = await readRoleFile(t.env, target);
      const draft = createEditRoleDraft(t.env, { ...target, version: disk.version }, parseRoleDocument(disk.raw), {
        operation: "edit",
      });
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer(
        "select",
        configPick(CONFIG_OPTION.description),
        configPick(CONFIG_OPTION.preview),
        (title: string, options: string[]) => {
          // Change trust/cwd after the preview was built but before confirmation lands.
          current = { ...t.env, projectTrusted: false, cwd: t.root };
          expect(title).toContain("Preview — confirm before save");
          expect(options[0]).toBe("Confirm save");
          return "Confirm save";
        },
        pick("Confirmation invalid", "Return to configuration"),
        configPick(CONFIG_OPTION.back),
        pick("Unsaved changes", "Discard changes"),
      );
      ctx.answer("input", "stale edit");
      // resolveEnv flips context only when the preview confirm callback runs.
      const exit = await runRoleConfigurator(ctx as any, draft, undefined, { resolveEnv: () => current });
      expect(exit).toEqual({ action: "discard" });
      expect(readRole(path)).toBe(before);
      expect(ctx._calls.notify.some((n) => /Confirmation invalid|stale|changed/i.test(n.message) || /changed/i.test(n.message))).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});
