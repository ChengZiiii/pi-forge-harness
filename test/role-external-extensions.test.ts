import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRoleEffectiveViews,
  evaluateExternalExtensions,
  evaluatePermissions,
  externalExtensionsEffectiveLine,
  externalExtensionsSummary,
  type RoleExternalExtensionView,
} from "../src/forge/pool/role-effective.js";
import {
  createEditRoleDraft,
  evaluateDraft,
  renderDraftCandidate,
  setDraftField,
  type DraftPermission,
} from "../src/forge/pool/role-draft.js";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import { validateRoleFields, validateToolsValue } from "../src/forge/pool/validation.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { prepareDraftPreview } from "../src/ui/role-operations.js";
import { buildConfigOptionEntries, CONFIG_OPTION, configHeaderLines } from "../src/ui/role-config-ui.js";
import { resetLanguage, setLanguage, t } from "../src/i18n.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import {
  createExternalExtensionsPickerState,
  externalExtensionsPanelTitle,
  externalExtensionsPickerRows,
  externalExtensionsStatusLines,
  runExternalExtensionsPicker,
  toggleExternalExtensionsRow,
} from "../src/ui/role-external-extensions.js";
import { makeRoleTestEnv, createScriptedCtx, sha256, writeRole } from "./role-test-helpers.js";

const ECHO_SOURCE = `export default function (pi) {
  pi.registerTool({
    name: "forge_echo_ext",
    label: "Echo",
    description: "Echo text",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async execute(toolCallId, params) {
      return { content: [{ type: "text", text: "echo:" + params.text }], details: { toolCallId } };
    },
  });
}
`;

function registerExtension(agentDir: string, opts: { name?: string; roles?: string[] } = {}): { path: string; sha256: string; name: string } {
  const name = opts.name ?? "echo-ext";
  const path = join(agentDir, `${name}.mjs`);
  writeFileSync(path, ECHO_SOURCE, "utf8");
  const digest = sha256(ECHO_SOURCE);
  writeFileSync(
    join(agentDir, "forgeharness.json"),
    JSON.stringify({
      workerExtensions: [{ name, path, sha256: digest, roles: opts.roles ?? ["coder"] }],
    }),
    "utf8",
  );
  return { path, sha256: digest, name };
}

function savedOf(permission: DraftPermission): true | string[] | false {
  if (permission.mode === "inherit") return true;
  if (permission.mode === "disabled") return false;
  return permission.names.length > 0 ? permission.names : false;
}

describe("external extensions evaluation", () => {
  it("distinguishes inherit, disabled, selected and legacy names without implicitly trusting them", () => {
    const tEnv = makeRoleTestEnv();
    try {
      registerExtension(tEnv.agentDir);
      const base = {
        roleName: "coder",
        env: tEnv.env,
        authorizedTools: ["read", "forge_echo_ext"],
      };
      const inherit = evaluateExternalExtensions({ ...base, saved: true });
      expect(inherit.savedMode).toBe("inherit");
      expect(inherit.effective).toEqual(["echo-ext"]);
      expect(inherit.trusted).toEqual(["echo-ext"]);
      expect(externalExtensionsEffectiveLine(inherit)).toContain("Preflight effective (re-verified at dispatch)");
      expect(externalExtensionsEffectiveLine(inherit)).toContain("Forge core management remains active");
      expect(externalExtensionsSummary(inherit)).toContain("preflight effective echo-ext");

      const disabled = evaluateExternalExtensions({ ...base, saved: false });
      expect(disabled.savedMode).toBe("disabled");
      expect(disabled.effective).toEqual([]);
      expect(disabled.restrictionReasons.join("\n")).toMatch(/disabled/i);

      const selected = evaluateExternalExtensions({
        ...base,
        saved: ["echo-ext", "legacy-saved"],
      });
      expect(selected.savedMode).toBe("selected");
      expect(selected.effective).toEqual(["echo-ext"]);
      expect(selected.trusted).toEqual(["echo-ext"]);
      const legacyEntry = selected.entries.find((entry) => entry.name === "legacy-saved")!;
      expect(legacyEntry).toMatchObject({ trusted: false, allowed: false, effective: false });
      expect(selected.blocked).toContainEqual(expect.objectContaining({ name: "legacy-saved" }));
      expect(selected.entries.find((entry) => entry.name === "echo-ext")?.effective).toBe(true);
    } finally {
      tEnv.cleanup();
    }
  });

  it("keeps explicit extension tools in authorization and blocks tampered or unauthorized batches", () => {
    const tEnv = makeRoleTestEnv();
    try {
      const ext = registerExtension(tEnv.agentDir);
      const base = { roleName: "coder", env: tEnv.env };
      const authorized = evaluateExternalExtensions({
        ...base,
        saved: ["echo-ext"],
        authorizedTools: ["read", "forge_echo_ext"],
      });
      expect(authorized.effective).toEqual(["echo-ext"]);
      expect(authorized.blocked).toEqual([]);
      expect(authorized.restrictionReasons).toEqual([]);

      const unauthorized = evaluateExternalExtensions({
        ...base,
        saved: true,
        authorizedTools: ["read"],
      });
      expect(unauthorized.effective).toEqual([]);
      expect(unauthorized.entries.find((entry) => entry.name === "echo-ext")?.effective ?? false).toBe(false);

      // Tampered registration: preview marks the whole batch blocked and effective is empty.
      writeFileSync(ext.path, `${ECHO_SOURCE}\n// tampered\n`, "utf8");
      const tampered = evaluateExternalExtensions({
        ...base,
        saved: true,
        authorizedTools: ["read", "forge_echo_ext"],
      });
      expect(tampered.effective).toEqual([]);
      expect(tampered.restrictionReasons.join("\n")).toMatch(/preflight blocked|sha256|digest|tamper/i);

      // Read-only presets never execute third-party extensions even when registered.
      const readOnly = evaluateExternalExtensions({
        ...base,
        roleName: "Explore",
        saved: ["echo-ext"],
        readOnlyPreset: true,
        authorizedTools: ["read", "forge_echo_ext"],
      });
      expect(readOnly.effective).toEqual([]);
      expect(readOnly.restrictionReasons.length).toBeGreaterThan(0);
    } finally {
      tEnv.cleanup();
    }
  });

  it("threads effective tools into permission evaluation without silently dropping explicit extension tools", () => {
    const tEnv = makeRoleTestEnv();
    try {
      registerExtension(tEnv.agentDir);
      const perms = evaluatePermissions({
        roleName: "coder",
        env: tEnv.env,
        data: { tools: "read, grep, forge_echo_ext", extensions: true },
      });
      expect(perms.declaredTools).toBe("list");
      expect(perms.effectiveTools).toEqual(["read", "grep", "forge_echo_ext"]);
      expect(perms.externalExtensions.savedMode).toBe("inherit");
      expect(perms.externalExtensions.effective).toEqual(["echo-ext"]);
      expect(perms.externalExtensions.restrictionReasons).toEqual([]);
      const noExtensionTool = evaluatePermissions({
        roleName: "coder",
        env: tEnv.env,
        data: { tools: "read, grep", extensions: true },
      });
      expect(noExtensionTool.effectiveTools).toEqual(["read", "grep"]);
      expect(noExtensionTool.externalExtensions.effective).toEqual([]);
      expect(noExtensionTool.externalExtensions.restrictionReasons.length).toBeGreaterThan(0);

      // Disabling extensions preserves the explicit tool list losslessly and
      // does not execute any extension.
      const disabled = evaluatePermissions({
        roleName: "coder",
        env: tEnv.env,
        data: { tools: "read, grep, forge_echo_ext", extensions: false },
      });
      expect(disabled.declaredTools).toBe("list");
      expect(disabled.effectiveTools).toEqual(["read", "grep", "forge_echo_ext"]);
      expect(disabled.extensions).toBe(false);
      expect(disabled.externalExtensions.effective).toEqual([]);

      // Wildcard expands only built-ins; explicitly listed extension tools are
      // kept, and other registered extension tools are never auto-added.
      const otherSource = ECHO_SOURCE.replace("forge_echo_ext", "forge_other_ext");
      const otherPath = join(tEnv.agentDir, "other-ext.mjs");
      writeFileSync(otherPath, otherSource, "utf8");
      writeFileSync(
        join(tEnv.agentDir, "forgeharness.json"),
        JSON.stringify({
          workerExtensions: [
            { name: "echo-ext", path: join(tEnv.agentDir, "echo-ext.mjs"), sha256: sha256(ECHO_SOURCE), roles: ["coder"] },
            { name: "other-ext", path: otherPath, sha256: sha256(otherSource), roles: ["coder"] },
          ],
        }),
        "utf8",
      );
      const wildcard = evaluatePermissions({
        roleName: "coder",
        env: tEnv.env,
        data: { tools: "*, forge_echo_ext", extensions: ["echo-ext"] },
      });
      expect(wildcard.declaredTools).toBe("wildcard");
      expect(wildcard.effectiveTools).toContain("forge_echo_ext");
      expect(wildcard.effectiveTools).not.toContain("forge_other_ext");
      expect(wildcard.externalExtensions.effective).toEqual(["echo-ext"]);

      // Unknown names and extension tools for another role remain invalid.
      const unknown = evaluatePermissions({
        roleName: "coder",
        env: tEnv.env,
        data: { tools: "read, forge_unknown_ext" },
      });
      expect(unknown.declaredTools).toBe("invalid");
      expect(unknown.effectiveTools).toEqual([]);
      const otherRole = evaluatePermissions({
        roleName: "other",
        env: tEnv.env,
        data: { tools: "read, forge_echo_ext" },
      });
      expect(otherRole.declaredTools).toBe("invalid");
      expect(otherRole.effectiveTools).toEqual([]);

      // Validation accepts only the explicit audited set and never opens up
      // arbitrary unknown names.
      expect(validateToolsValue("read, forge_echo_ext", { extensionTools: ["forge_echo_ext"] }).state).toBe("list");
      expect(validateToolsValue("read, forge_other_ext", { extensionTools: ["forge_echo_ext"] }).state).toBe("invalid");
      expect(validateRoleFields(
        { description: "trusted", tools: "read, forge_echo_ext" },
        { policy: "legacy", roleName: "coder", extensionTools: ["forge_echo_ext"] },
      ).filter((diag) => diag.severity === "error")).toEqual([]);

      // Draft parsing/render keeps explicit extension tools and disabled
      // extensions byte-for-byte when unrelated fields are untouched.
      const raw = "---\ndescription: trusted role\ntools: read, grep, forge_echo_ext\nextensions: false\n---\n\nBody\n";
      writeRole(tEnv.env, "global", "coder", raw);
      const target = resolveRoleTarget(tEnv.env, "coder", "global");
      const doc = parseRoleDocument(raw);
      const draft = createEditRoleDraft(tEnv.env, target!, doc);
      expect(draft.fields.tools).toEqual({ mode: "selected", names: ["read", "grep", "forge_echo_ext"] });
      expect(draft.diagnostics.filter((diag) => diag.severity === "error")).toEqual([]);
      expect(renderDraftCandidate(draft)).toEqual({ content: raw, changed: false });
      const edited = setDraftField(draft, "description", "trusted updated").draft;
      const rendered = renderDraftCandidate(edited);
      expect(rendered.content).toContain("tools: read, grep, forge_echo_ext");
      expect(rendered.content).toContain("extensions: false");
      expect(evaluateDraft(edited).canSave).toBe(true);

      // A later tamper makes the extension tool unverifiable, so validation
      // rejects it rather than silently trusting cached metadata.
      writeFileSync(join(tEnv.agentDir, "echo-ext.mjs"), `${ECHO_SOURCE}\n// tampered\n`, "utf8");
      const tampered = evaluatePermissions({
        roleName: "coder",
        env: tEnv.env,
        data: { tools: "read, grep, forge_echo_ext", extensions: true },
      });
      expect(tampered.declaredTools).toBe("invalid");
      expect(tampered.effectiveTools).toEqual([]);
    } finally {
      tEnv.cleanup();
    }
  });
});

describe("external extensions panel and standard RPC picker", () => {
  it("shows clearly labeled saved/preflight lines and disables Add when no trusted names exist", () => {
    const tEnv = makeRoleTestEnv();
    try {
      setLanguage("zh");
      const view: RoleExternalExtensionView = {
        saved: ["legacy-saved"],
        savedMode: "selected",
        effective: [],
        trusted: [],
        entries: [{ name: "legacy-saved", trusted: false, allowed: false, effective: false, reason: "未登记" }],
        blocked: [{ name: "legacy-saved", reason: "未登记" }],
        restrictionReasons: ["限制一", "限制一"],
        legacy: true,
      };
      const lines = externalExtensionsStatusLines(view);
      expect(lines[0]).toContain("所选模式（保存后）");
      expect(lines[1]).toContain("预检生效（派遣时再次核验）");
      expect(new Set(lines).size).toBe(lines.length);
      expect(externalExtensionsPanelTitle()).toBe("权限 · 外部扩展");

      const state = createExternalExtensionsPickerState({ mode: "selected", names: ["legacy-saved"] });
      const rows = externalExtensionsPickerRows(state, () => view);
      expect(rows.some((row) => row.key === "action:add" && row.selectable)).toBe(false);
      expect(rows.some((row) => row.key === "info:no-trusted" && /forgeharness\.json/.test(row.label) && /workerExtensions/.test(row.label))).toBe(true);
      const add = rows.find((row) => row.key === "action:add");
      expect(add).toBeUndefined();
      expect(toggleExternalExtensionsRow(state, add, () => view).addRequested).toBeUndefined();

      // With a registered trusted name, Add is available and selecting it requests input.
      registerExtension(tEnv.agentDir);
      const trustedView = evaluateExternalExtensions({
        roleName: "coder",
        env: tEnv.env,
        saved: true,
        authorizedTools: ["read", "forge_echo_ext"],
      });
      const trustedRows = externalExtensionsPickerRows(state, () => trustedView);
      const addRow = trustedRows.find((row) => row.key === "action:add");
      expect(addRow?.selectable).toBe(true);
      expect(toggleExternalExtensionsRow(state, addRow, () => trustedView).addRequested).toBe(true);
      expect(t("Permissions · External Extensions", "权限 · 外部扩展")).toBe("权限 · 外部扩展");
    } finally {
      resetLanguage();
      tEnv.cleanup();
    }
  });

  it("uses standard select/input in RPC, never invokes custom(), and cancels without mutating", async () => {
    const tEnv = makeRoleTestEnv();
    try {
      registerExtension(tEnv.agentDir);
      const evaluate = (permission: DraftPermission): RoleExternalExtensionView => evaluateExternalExtensions({
        roleName: "coder",
        env: tEnv.env,
        saved: savedOf(permission),
        authorizedTools: ["read", "forge_echo_ext"],
      });
      const initial: DraftPermission = { mode: "inherit", names: [] };
      const makeCtx = (mode: "rpc" | "tui", customImpl?: () => Promise<any>) => {
        const ctx = createScriptedCtx({ env: tEnv.env });
        (ctx as any).mode = mode;
        let customCalls = 0;
        if (customImpl) {
          ctx.ui.custom = async () => {
            customCalls++;
            return await customImpl();
          };
        }
        return { ctx, customCalls: () => customCalls };
      };

      // Esc/cancel returns undefined, preserving the draft selection.
      const esc = makeCtx("rpc");
      esc.ctx.answer("select", undefined);
      expect(await runExternalExtensionsPicker(esc.ctx as any, { initial, evaluate })).toBeUndefined();
      expect(esc.ctx._calls.select).toHaveLength(1);
      expect(esc.ctx._calls.select[0].title).toContain("Selected mode (after save)");
      expect(esc.ctx._calls.select[0].title).toContain("Trusted for this role: echo-ext");
      expect(esc.ctx._calls.select[0].options.some((option) => option.includes("None (disable external extensions)"))).toBe(true);
      expect(esc.ctx._calls.input).toHaveLength(0);

      const listed = esc.ctx._calls.select[0].options;

      // Standard select disabled/inherit paths need no input. Select the
      // matching option from the options supplied to each fresh call.
      const choose = (needle: string) => (_title: string, options: string[]) =>
        options.find((option) => option.includes(needle));
      const disabled = makeCtx("rpc");
      disabled.ctx.answer("select", choose("None (disable external extensions)"));
      expect(await runExternalExtensionsPicker(disabled.ctx as any, { initial, evaluate })).toEqual({ mode: "disabled", names: [] });

      const inheritCtx = makeCtx("rpc");
      inheritCtx.ctx.answer("select", choose("Inherit allowed external extensions"));
      expect(await runExternalExtensionsPicker(inheritCtx.ctx as any, { initial: { mode: "selected", names: ["legacy-saved"] }, evaluate })).toEqual({ mode: "inherit", names: [] });

      // Standard select + input accepts trusted names and legacy saved names, rejects unknown names with a warning and re-prompts.
      const selectedCtx = makeCtx("rpc");
      selectedCtx.ctx.answer("select", choose("Specify trusted extensions"));
      selectedCtx.ctx.answer("input", "unknown-ext", "echo-ext, legacy-saved");
      const result = await runExternalExtensionsPicker(selectedCtx.ctx as any, {
        initial: { mode: "selected", names: ["legacy-saved"] },
        evaluate,
      });
      expect(result).toEqual({ mode: "selected", names: ["echo-ext", "legacy-saved"] });
      expect(selectedCtx.ctx._calls.input).toHaveLength(2);
      expect(selectedCtx.ctx._calls.notify).toHaveLength(1);
      expect(selectedCtx.ctx._calls.notify[0].message).toContain("unknown-ext");
      expect(selectedCtx.ctx._calls.notify[0].message).toContain("forgeharness.json workerExtensions");
      expect(selectedCtx.customCalls()).toBe(0);

      // Empty input means disabled, and RPC never touches custom().
      const emptyCtx = makeCtx("rpc");
      emptyCtx.ctx.answer("select", choose("Specify trusted extensions"));
      emptyCtx.ctx.answer("input", "");
      expect(await runExternalExtensionsPicker(emptyCtx.ctx as any, { initial, evaluate })).toEqual({ mode: "disabled", names: [] });
      expect(emptyCtx.customCalls()).toBe(0);
    } finally {
      resetLanguage();
      tEnv.cleanup();
    }
  });
});

describe("external extensions width and dedupe helpers", () => {
  it("keeps preflight labels within 120 columns when truncated or wrapped", () => {
    resetLanguage();
    const tEnv = makeRoleTestEnv();
    try {
      registerExtension(tEnv.agentDir);
      const view = evaluateExternalExtensions({
        roleName: "coder",
        env: tEnv.env,
        saved: true,
        authorizedTools: ["read", "forge_echo_ext"],
      });
      const status = externalExtensionsStatusLines(view);
      expect(status.join("\n")).not.toMatch(/already active/i);
      expect(visibleWidth(status[0]!)).toBeLessThanOrEqual(120);
      expect(visibleWidth(status[1]!)).toBeLessThanOrEqual(120);
      expect(t("Preflight effective (re-verified at dispatch): x · Forge core management remains active", "")).toContain("re-verified at dispatch");
    } finally {
      tEnv.cleanup();
    }
  });

  it("labels current versus after-save once in preview/header/options and bounds lines to terminal width", async () => {
    const tEnv = makeRoleTestEnv();
    try {
      const raw = "---\ndescription: bounded role\nextensions: false\n---\n\nBody\n";
      writeRole(tEnv.env, "project", "coder", raw);
      const target = resolveRoleTarget(tEnv.env, "coder", "project");
      const draft = createEditRoleDraft(tEnv.env, target, parseRoleDocument(raw));
      const selected = (await buildRoleEffectiveViews(tEnv.env, undefined))
        .find((view) => view.target.scope === "project" && view.target.roleName.toLowerCase() === "coder")!;
      expect(selected).toBeDefined();

      for (const lang of ["en", "zh"] as const) {
        if (lang === "zh") setLanguage("zh");
        else resetLanguage();
        const prepared = prepareDraftPreview(draft, undefined, undefined, selected, tEnv.env);
        const lines = prepared.preview.summaryLines;
        const text = lines.join("\n");
        if (lang === "en") {
          expect(lines.filter((line) => line.startsWith("Current external extensions:")).length).toBe(1);
          expect(lines.filter((line) => line.startsWith("After save — external extensions:")).length).toBe(1);
          expect(lines.filter((line) => line.startsWith("Current external extension restriction:")).length).toBe(1);
          expect(lines.filter((line) => line.startsWith("After save — external extension restriction:")).length).toBe(1);
          expect(text).not.toContain("Note: External extensions:");
        } else {
          expect(lines.filter((line) => line.startsWith("当前外部扩展：")).length).toBe(1);
          expect(lines.filter((line) => line.startsWith("保存后 — 外部扩展：")).length).toBe(1);
          expect(lines.filter((line) => line.startsWith("当前外部扩展限制：")).length).toBe(1);
          expect(lines.filter((line) => line.startsWith("保存后 — 外部扩展限制：")).length).toBe(1);
          expect(text).not.toContain("说明：外部扩展");
        }

        // Header and option labels fit within a 120-column terminal.
        const header = configHeaderLines(draft, prepared.evaluation, selected, undefined, false, {
          columns: 120,
          rows: 50,
        });
        for (const line of header) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(116);
        }
        const entries = buildConfigOptionEntries(draft, prepared.evaluation, true, {
          compact: false,
          maxWidth: 114,
          currentExtensions: selected.permissions.externalExtensions,
        });
        for (const entry of entries) {
          expect(visibleWidth(entry.label)).toBeLessThanOrEqual(114);
        }
        const extLabel = entries.find((entry) => entry.key === CONFIG_OPTION.extensions)!.label;
        expect(extLabel).toContain(lang === "en" ? "current" : "当前");
        expect(extLabel).toContain(lang === "en" ? "after save" : "保存后");
        expect(extLabel).toContain(lang === "en" ? "preflight effective" : "预检生效");
      }
    } finally {
      resetLanguage();
      tEnv.cleanup();
    }
  });
});
