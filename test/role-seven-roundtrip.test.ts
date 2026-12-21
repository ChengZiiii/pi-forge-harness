import { describe, expect, it } from "vitest";
import { BUILTIN_TOOL_NAMES } from "../src/agent-types.js";
import { getLanguage, setLanguage } from "../src/i18n.js";
import {
  createEditRoleDraft,
  evaluateDraft,
} from "../src/forge/pool/role-draft.js";
import { parseRoleDocument } from "../src/forge/pool/role-document.js";
import { readRoleFile } from "../src/forge/pool/role-store.js";
import {
  resolveRoleTarget,
  type RoleEnvironment,
} from "../src/forge/pool/role-target.js";
import {
  CONFIG_OPTION,
  openRoleTarget,
  runNewRoleFlow,
} from "../src/ui/role-config-ui.js";
import { PreviewComponent } from "../src/ui/role-preview.js";
import {
  createToolsPickerState,
  toolsPickerRows,
} from "../src/ui/role-multiselect.js";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  readRole,
  rolePath,
  sha256,
  writeRole,
  type RoleTestEnv,
} from "./role-test-helpers.js";

const SEVEN = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
const SEVEN_SORTED = [...SEVEN].sort();
const ALL_SEVEN_EXPLICIT = [...SEVEN].sort().join(", ");

type Lang = "en" | "zh";
type CustomScript = (component: any, tui: any) => void;

interface CustomDriver {
  invocations: string[];
  pending(): { tools: number; previews: number };
}

function installCustomDriver(
  ctx: any,
  scripts: { tools?: CustomScript[]; previews?: CustomScript[] },
  options: { rows?: number; columns?: number } = {},
): CustomDriver {
  const toolsQueue = [...(scripts.tools ?? [])];
  const previewQueue = [...(scripts.previews ?? [])];
  const invocations: string[] = [];
  const rows = options.rows ?? 48;
  const columns = options.columns ?? 100;
  ctx.ui.custom = async (factory: any) =>
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (value: any) => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      const tui = {
        terminal: { rows, columns },
        requestRender() {},
      };
      try {
        const component = factory(tui, {}, {}, done);
        if (component instanceof PreviewComponent) {
          invocations.push("preview");
          const handler = previewQueue.shift();
          if (!handler) throw new Error(`Unexpected preview invocation #${invocations.length}`);
          handler(component, tui);
        } else if (
          component &&
          typeof component.handleInput === "function" &&
          typeof component.render === "function"
        ) {
          invocations.push("tools");
          const handler = toolsQueue.shift();
          if (!handler) throw new Error(`Unexpected tools picker invocation #${invocations.length}`);
          handler(component, tui);
        } else {
          throw new Error(`Unexpected custom component: ${component?.constructor?.name ?? typeof component}`);
        }
        if (!settled) throw new Error(`Custom ${invocations.at(-1)} handler did not settle via keys`);
      } catch (error) {
        reject(error);
      }
    });
  return {
    invocations,
    pending: () => ({ tools: toolsQueue.length, previews: previewQueue.length }),
  };
}

function configPrefix(kind: "tools" | "preview" | "back", lang: Lang): string {
  if (kind === "tools") return lang === "zh" ? "权限 · 工具" : CONFIG_OPTION.tools;
  if (kind === "preview") return lang === "zh" ? "预览并保存" : CONFIG_OPTION.preview;
  return lang === "zh" ? "返回" : CONFIG_OPTION.back;
}

function pickConfig(prefix: string, lang: Lang) {
  return (title: string, options: string[]): string => {
    expect(title).toContain(lang === "zh" ? "角色配置 —" : "Role configuration —");
    const found = options.find((option) => option.startsWith(prefix));
    if (!found) throw new Error(`Missing config option '${prefix}' in: ${options.join(" | ")}`);
    return found;
  };
}

function pickReceiptBack(lang: Lang, operation = "edit") {
  return (title: string, options: string[]): string => {
    expect(title).toContain(lang === "zh" ? `操作：${operation}` : `Operation: ${operation}`);
    const label = lang === "zh" ? "返回角色池" : "Back to Role Pool";
    expect(options).toContain(label);
    return label;
  };
}

function toolRowIndex(key: string): number {
  const rows = toolsPickerRows(createToolsPickerState({ mode: "default", names: [] }));
  const index = rows.findIndex((row) => row.key === key);
  if (index < 0) throw new Error(`Missing tools picker row: ${key}`);
  return index;
}

function pressDownTo(component: any, rowIndex: number): void {
  for (let i = 0; i < rowIndex; i++) component.handleInput("down");
}

function selectToolScript(tool: string, capture?: (lines: string[]) => void): CustomScript {
  return (component) => {
    pressDownTo(component, toolRowIndex(`tool:${tool}`));
    component.handleInput("space");
    if (capture) capture(component.render(100));
    component.handleInput("enter");
  };
}

function selectTwoToolsScript(first: string, second: string): CustomScript {
  return (component) => {
    const firstIndex = toolRowIndex(`tool:${first}`);
    const secondIndex = toolRowIndex(`tool:${second}`);
    if (secondIndex < firstIndex) throw new Error("selectTwoToolsScript expects ascending tool rows");
    pressDownTo(component, firstIndex);
    component.handleInput("space");
    for (let i = firstIndex; i < secondIndex; i++) component.handleInput("down");
    component.handleInput("space");
    component.handleInput("enter");
  };
}

function selectModeScript(mode: "default" | "none" | "wildcard"): CustomScript {
  return (component) => {
    pressDownTo(component, toolRowIndex(`mode:${mode}`));
    component.handleInput("space");
    component.handleInput("enter");
  };
}

function selectAllSevenScript(): CustomScript {
  return (component) => {
    const rows = toolsPickerRows(createToolsPickerState({ mode: "default", names: [] }));
    const toolRows = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.key.startsWith("tool:"))
      .map(({ index }) => index);
    let focusIndex = 0;
    for (const rowIndex of toolRows) {
      for (let i = focusIndex; i < rowIndex; i++) component.handleInput("down");
      focusIndex = rowIndex;
      component.handleInput("space");
    }
    component.handleInput("enter");
  };
}

function confirmPreviewScript(capture?: (lines: string[]) => void): CustomScript {
  return (component) => {
    if (capture) capture(component.render(100));
    component.handleInput("enter");
  };
}

function checkboxForTool(lines: string[], tool: string): string[] {
  const escaped = tool.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\[([x ])\\] ${escaped}(?:\\s|$)`);
  return lines.flatMap((line) => {
    const match = line.match(re);
    return match ? [match[1]!] : [];
  });
}

function expectToolChecks(lines: string[], selected: readonly string[]): void {
  for (const tool of SEVEN) {
    const boxes = checkboxForTool(lines, tool);
    expect(boxes, `rendered checkbox for ${tool}`).toHaveLength(1);
    expect(boxes[0], `checkbox state for ${tool}`).toBe(selected.includes(tool) ? "x" : " ");
  }
}

async function readStoredRole(env: RoleEnvironment, roleName: string) {
  const target = resolveRoleTarget(env, roleName, "global");
  const disk = await readRoleFile(env, target);
  const doc = parseRoleDocument(disk.raw);
  expect(doc.valid).toBe(true);
  const draft = createEditRoleDraft(env, { ...target, version: disk.version }, doc, { operation: "edit" });
  const evaluation = evaluateDraft(draft);
  expect(evaluation.errors).toEqual([]);
  return { raw: disk.raw, doc, draft, evaluation, target, path: target.path! };
}

async function saveRoleThroughUi(options: {
  env: RoleEnvironment;
  roleName: string;
  lang?: Lang;
  tools: CustomScript;
  preview?: CustomScript;
}) {
  const lang = options.lang ?? "en";
  const target = resolveRoleTarget(options.env, options.roleName, "global");
  const ctx = createScriptedCtx({ env: options.env });
  const driver = installCustomDriver(ctx, {
    tools: [options.tools],
    previews: [options.preview ?? confirmPreviewScript()],
  });
  ctx.answer(
    "select",
    pickConfig(configPrefix("tools", lang), lang),
    pickConfig(configPrefix("preview", lang), lang),
    pickReceiptBack(lang),
  );
  const result = await openRoleTarget(ctx as any, options.env, target, undefined, () => options.env);
  expect(result).toEqual({});
  expect(driver.invocations).toEqual(["tools", "preview"]);
  expect(driver.pending()).toEqual({ tools: 0, previews: 0 });
  return { ctx, target, driver };
}

async function reopenAndCapture(options: {
  env: RoleEnvironment;
  roleName: string;
  lang: Lang;
  selectedTools: readonly string[];
}) {
  const { env, roleName, lang } = options;
  const target = resolveRoleTarget(env, roleName, "global");
  const ctx = createScriptedCtx({ env });
  let pickerLines: string[] = [];
  let configTitle = "";
  let configOptions: string[] = [];
  const driver = installCustomDriver(ctx, {
    tools: [
      (component) => {
        pickerLines = component.render(100);
        component.handleInput("escape");
      },
    ],
  });
  ctx.answer(
    "select",
    pickConfig(configPrefix("tools", lang), lang),
    (title: string, selectOptions: string[]) => {
      configTitle = title;
      configOptions = selectOptions;
      const back = selectOptions.find((option) => option.startsWith(configPrefix("back", lang)));
      if (!back) throw new Error(`Missing config back option in: ${selectOptions.join(" | ")}`);
      return back;
    },
  );
  const result = await openRoleTarget(ctx as any, env, target, undefined, () => env);
  expect(result).toEqual({});
  expect(driver.invocations).toEqual(["tools"]);
  expect(driver.pending()).toEqual({ tools: 0, previews: 0 });
  return { ctx, pickerLines, configTitle, configOptions };
}

function roleFixture(name: string, toolsYaml: string | undefined, description = `${name} description`): string {
  const lines = ["---", `description: ${description}`];
  if (toolsYaml !== undefined) lines.push(`tools: ${toolsYaml}`);
  lines.push("---", "", `Body for ${name}`, "");
  return lines.join("\n");
}

describe("seven-tool role UI round-trip (unify-tools-and-permission-modes 2.2)", () => {
  it("lists exactly the seven built-in tools once in the picker directory", () => {
    expect([...BUILTIN_TOOL_NAMES].sort()).toEqual(SEVEN_SORTED);
    expect(new Set(BUILTIN_TOOL_NAMES).size).toBe(7);
  });

  it("selects, saves, and reopens each of the seven tools individually", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      for (const tool of SEVEN) {
        const roleName = `single-${tool}`;
        const path = writeRole(t.env, "global", roleName, roleFixture(roleName, undefined));

        let pickerAfterToggle: string[] = [];
        await saveRoleThroughUi({
          env: t.env,
          roleName,
          tools: selectToolScript(tool, (lines) => {
            pickerAfterToggle = lines;
          }),
        });
        expect(pickerAfterToggle.some((line) => line.includes("[x] " + tool))).toBe(true);
        expectToolChecks(pickerAfterToggle, [tool]);

        const stored = await readStoredRole(t.env, roleName);
        expect(stored.path).toBe(path);
        expect(stored.doc.data.tools).toBe(tool);
        expect(stored.draft.fields.tools).toEqual({ mode: "selected", names: [tool] });
        expect(stored.evaluation.permissions?.declaredTools).toBe("list");
        expect(stored.evaluation.permissions?.effectiveTools).toEqual([tool]);

        const reopened = await reopenAndCapture({
          env: t.env,
          roleName,
          lang: "en",
          selectedTools: [tool],
        });
        expect(reopened.configTitle).toContain(`Role configuration — ${roleName}`);
        expect(reopened.configTitle).toMatch(/Modified: no/);
        expect(reopened.configOptions).toContain(`${CONFIG_OPTION.tools}: ${tool}`);
        expectToolChecks(reopened.pickerLines, [tool]);
        expect(reopened.pickerLines.some((line) => line.includes("Esc cancel (draft unchanged)"))).toBe(true);
      }
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("round-trips tools: none through save and reopen", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const roleName = "none-role";
      writeRole(t.env, "global", roleName, roleFixture(roleName, "read"));

      let pickerLines: string[] = [];
      await saveRoleThroughUi({
        env: t.env,
        roleName,
        tools: (component) => {
          pressDownTo(component, toolRowIndex("mode:none"));
          component.handleInput("space");
          pickerLines = component.render(100);
          component.handleInput("enter");
        },
      });
      expect(pickerLines.some((line) => line.includes("[x] None — no built-in tools (tools: none)"))).toBe(true);
      expectToolChecks(pickerLines, []);

      const stored = await readStoredRole(t.env, roleName);
      expect(stored.doc.data.tools).toBe("none");
      expect(stored.draft.fields.tools).toEqual({ mode: "none", names: [] });
      expect(stored.evaluation.permissions?.declaredTools).toBe("none");
      expect(stored.evaluation.permissions?.effectiveTools).toEqual([]);

      const reopened = await reopenAndCapture({ env: t.env, roleName, lang: "en", selectedTools: [] });
      expect(reopened.configTitle).toMatch(/Modified: no/);
      expect(reopened.configOptions).toContain(`${CONFIG_OPTION.tools}: none`);
      expect(reopened.pickerLines.some((line) => line.includes("[x] None — no built-in tools (tools: none)"))).toBe(true);
      expectToolChecks(reopened.pickerLines, []);
      expect(reopened.pickerLines.some((line) => line.includes("none = no built-in tools"))).toBe(true);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("round-trips the default mode by omitting the tools key and reopening all seven tools", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const roleName = "default-role";
      writeRole(t.env, "global", roleName, roleFixture(roleName, "read"));

      let pickerLines: string[] = [];
      await saveRoleThroughUi({
        env: t.env,
        roleName,
        tools: (component) => {
          component.handleInput("space"); // initial focus is mode:default
          pickerLines = component.render(100);
          component.handleInput("enter");
        },
      });
      expect(pickerLines.some((line) => line.includes("[x] Default — all built-in tools (omit tools key)"))).toBe(true);
      expect(pickerLines.some((line) => line.includes("[ ] read — inherited from default"))).toBe(true);
      expectToolChecks(pickerLines, []);

      const stored = await readStoredRole(t.env, roleName);
      expect(stored.raw).not.toMatch(/^tools:/m);
      expect(stored.doc.data.tools).toBeUndefined();
      expect(stored.draft.fields.tools).toEqual({ mode: "default", names: [] });
      expect(stored.evaluation.permissions?.declaredTools).toBe("default");
      expect(stored.evaluation.permissions?.effectiveTools).toEqual([...BUILTIN_TOOL_NAMES]);

      const reopened = await reopenAndCapture({ env: t.env, roleName, lang: "en", selectedTools: [] });
      expect(reopened.configTitle).toMatch(/Modified: no/);
      expect(reopened.configOptions).toContain(`${CONFIG_OPTION.tools}: default (all built-in tools)`);
      expect(reopened.pickerLines.some((line) => line.includes("[x] Default — all built-in tools (omit tools key)"))).toBe(true);
      expect(reopened.pickerLines.filter((line) => line.includes("— inherited from default"))).toHaveLength(7);
      expectToolChecks(reopened.pickerLines, []);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("round-trips wildcard tools: '*' and expands all seven on reopen", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const roleName = "wildcard-role";
      writeRole(t.env, "global", roleName, roleFixture(roleName, "read"));

      let pickerLines: string[] = [];
      await saveRoleThroughUi({
        env: t.env,
        roleName,
        tools: (component) => {
          pressDownTo(component, toolRowIndex("mode:wildcard"));
          component.handleInput("space");
          pickerLines = component.render(100);
          component.handleInput("enter");
        },
      });
      expect(pickerLines.some((line) => line.includes("[x] Wildcard — all built-in tools (tools: '*')"))).toBe(true);
      expectToolChecks(pickerLines, []);

      const stored = await readStoredRole(t.env, roleName);
      expect(stored.raw).toMatch(/^tools:\s*['"]?\*['"]?\s*$/m);
      expect(stored.doc.data.tools).toBe("*");
      expect(stored.draft.fields.tools).toEqual({ mode: "selected", names: ["*"] });
      expect(stored.evaluation.permissions?.declaredTools).toBe("wildcard");
      expect(stored.evaluation.permissions?.declaredToolsLabel).toBe("wildcard (*)");
      expect(stored.evaluation.permissions?.effectiveTools).toEqual([...BUILTIN_TOOL_NAMES]);

      const reopened = await reopenAndCapture({ env: t.env, roleName, lang: "en", selectedTools: [] });
      expect(reopened.configTitle).toMatch(/Modified: no/);
      expect(reopened.configOptions).toContain(`${CONFIG_OPTION.tools}: *`);
      expect(reopened.pickerLines.some((line) => line.includes("[x] Wildcard — all built-in tools (tools: '*')"))).toBe(true);
      expectToolChecks(reopened.pickerLines, []);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("saves explicit all-seven selection as a concrete list distinct from wildcard and reopens it", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const roleName = "explicit-all-role";
      writeRole(t.env, "global", roleName, roleFixture(roleName, "none"));

      let pickerLines: string[] = [];
      await saveRoleThroughUi({
        env: t.env,
        roleName,
        tools: (component) => {
          // Toggle all seven concrete tool rows; capture before submitting.
          const rows = toolsPickerRows(createToolsPickerState({ mode: "default", names: [] }));
          const toolRows = rows
            .map((row, index) => ({ row, index }))
            .filter(({ row }) => row.key.startsWith("tool:"))
            .map(({ index }) => index);
          let focusIndex = 0;
          for (const rowIndex of toolRows) {
            for (let i = focusIndex; i < rowIndex; i++) component.handleInput("down");
            focusIndex = rowIndex;
            component.handleInput("space");
          }
          pickerLines = component.render(100);
          component.handleInput("enter");
        },
      });
      expect(pickerLines.some((line) => line.includes("[x] Default —"))).toBe(false);
      expect(pickerLines.some((line) => line.includes("[x] Wildcard —"))).toBe(false);
      expectToolChecks(pickerLines, SEVEN_SORTED);

      const stored = await readStoredRole(t.env, roleName);
      expect(stored.doc.data.tools).toBe(ALL_SEVEN_EXPLICIT);
      expect(stored.doc.data.tools).not.toBe("*");
      expect(String(stored.doc.data.tools)).not.toContain("*");
      expect(stored.draft.fields.tools).toEqual({ mode: "selected", names: SEVEN_SORTED });
      expect(stored.evaluation.permissions?.declaredTools).toBe("list");
      expect([...(stored.evaluation.permissions?.effectiveTools ?? [])].sort()).toEqual(SEVEN_SORTED);

      const reopened = await reopenAndCapture({ env: t.env, roleName, lang: "en", selectedTools: SEVEN_SORTED });
      expect(reopened.configTitle).toMatch(/Modified: no/);
      expect(reopened.configOptions).toContain(`${CONFIG_OPTION.tools}: ${ALL_SEVEN_EXPLICIT}`);
      expectToolChecks(reopened.pickerLines, SEVEN_SORTED);
      expect(reopened.pickerLines.some((line) => line.includes("[x] Wildcard —"))).toBe(false);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("keeps Chinese and English panels, picker, preview, receipt and reopened labels aligned", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("zh");
      const roleName = "bilingual-role";
      writeRole(t.env, "global", roleName, roleFixture(roleName, "none"));

      let pickerBeforeZh: string[] = [];
      let previewSummaryZh: string[] = [];
      let previewDiffZh: string[] = [];
      let previewFullZh: string[] = [];
      const { ctx } = await saveRoleThroughUi({
        env: t.env,
        roleName,
        lang: "zh",
        tools: (component) => {
          pressDownTo(component, toolRowIndex("tool:find"));
          pickerBeforeZh = component.render(100);
          component.handleInput("space");
          component.handleInput("enter");
        },
        preview: (component) => {
          previewSummaryZh = component.render(100);
          component.handleInput("d");
          previewDiffZh = component.render(100);
          component.handleInput("f");
          previewFullZh = component.render(100);
          component.handleInput("enter");
        },
      });

      // Initial configuration panel is Chinese and exposes the tools/preview entries.
      expect(ctx._calls.select[0]?.title).toContain("角色配置 — bilingual-role");
      expect(ctx._calls.select[0]?.options.some((option) => option.startsWith("权限 · 工具"))).toBe(true);
      expect(ctx._calls.select[0]?.options.some((option) => option.startsWith("预览并保存"))).toBe(true);
      // Chinese picker labels and status before selecting find.
      expect(pickerBeforeZh.some((line) => line.includes("权限 · 工具"))).toBe(true);
      expect(pickerBeforeZh.some((line) => line.includes("默认 — 所有内置工具（省略 tools 键）"))).toBe(true);
      expect(pickerBeforeZh.some((line) => line.includes("无 — 不使用内置工具（tools: none）"))).toBe(true);
      expect(pickerBeforeZh.some((line) => line.includes("通配 — 所有内置工具（tools: '*'）"))).toBe(true);
      expect(pickerBeforeZh.some((line) => line.includes("默认 = 所有受运行时限制的内置工具"))).toBe(true);
      expect(pickerBeforeZh.some((line) => line.includes("Esc 取消（草稿不变）"))).toBe(true);
      expectToolChecks(pickerBeforeZh, []);
      // Chinese preview wizard tabs, summary, diff, full content and confirmation hint.
      const summaryTextZh = previewSummaryZh.join("\n");
      expect(summaryTextZh).toContain("预览 — edit bilingual-role");
      expect(summaryTextZh).toContain("[* 摘要 s]");
      expect(summaryTextZh).toContain("操作：edit");
      expect(summaryTextZh).toContain("角色：bilingual-role");
      expect(summaryTextZh).toContain("权限预览：声明 find；生效 find");
      expect(summaryTextZh).toContain("按 Enter 确认并保存");
      expect(previewDiffZh.join("\n")).toContain("-tools: none");
      expect(previewDiffZh.join("\n")).toContain("+tools: find");
      expect(previewFullZh.join("\n")).toContain("tools: find");
      // Chinese receipt.
      expect(ctx._calls.select[2]?.title).toContain("操作：edit");
      expect(ctx._calls.select[2]?.options).toContain("返回角色池");

      const stored = await readStoredRole(t.env, roleName);
      expect(stored.doc.data.tools).toBe("find");
      expect(stored.draft.fields.tools).toEqual({ mode: "selected", names: ["find"] });

      // Reopen in Chinese and verify localized labels and selection.
      const reopenedZh = await reopenAndCapture({
        env: t.env,
        roleName,
        lang: "zh",
        selectedTools: ["find"],
      });
      expect(reopenedZh.configTitle).toContain("角色配置 — bilingual-role");
      expect(reopenedZh.configTitle).toContain("已修改：否");
      expect(reopenedZh.configOptions).toContain("权限 · 工具: find");
      expect(reopenedZh.pickerLines.some((line) => line.includes("权限 · 工具"))).toBe(true);
      expect(reopenedZh.pickerLines.some((line) => line.includes("Esc 取消（草稿不变）"))).toBe(true);
      expectToolChecks(reopenedZh.pickerLines, ["find"]);

      // Reopen the same saved file in English; data stays identical and labels switch.
      setLanguage("en");
      const reopenedEn = await reopenAndCapture({
        env: t.env,
        roleName,
        lang: "en",
        selectedTools: ["find"],
      });
      expect(reopenedEn.configTitle).toContain("Role configuration — bilingual-role");
      expect(reopenedEn.configTitle).toContain("Modified: no");
      expect(reopenedEn.configOptions).toContain(`${CONFIG_OPTION.tools}: find`);
      expect(reopenedEn.pickerLines.some((line) => line.includes("Permissions · Tools"))).toBe(true);
      expect(reopenedEn.pickerLines.some((line) => line.includes("Default — all built-in tools (omit tools key)"))).toBe(true);
      expect(reopenedEn.pickerLines.some((line) => line.includes("Wildcard — all built-in tools (tools: '*')"))).toBe(true);
      expect(reopenedEn.pickerLines.some((line) => line.includes("Esc cancel (draft unchanged)"))).toBe(true);
      expectToolChecks(reopenedEn.pickerLines, ["find"]);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("walks the preview wizard across summary/diff/full, supports back without writing, then confirms", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const roleName = "preview-wizard";
      const path = writeRole(t.env, "global", roleName, roleFixture(roleName, "none"));
      const initialRaw = readRole(path);
      const target = resolveRoleTarget(t.env, roleName, "global");
      const ctx = createScriptedCtx({ env: t.env });

      let summaryLines: string[] = [];
      let diffLines: string[] = [];
      let fullLines: string[] = [];
      let rawAtSecondConfirm = "";
      let previewCalls = 0;
      const driver = installCustomDriver(ctx, {
        tools: [
          (component) => {
            const findIndex = toolRowIndex("tool:find");
            const lsIndex = toolRowIndex("tool:ls");
            pressDownTo(component, findIndex);
            component.handleInput("space");
            for (let i = findIndex; i < lsIndex; i++) component.handleInput("down");
            component.handleInput("space");
            component.handleInput("enter");
          },
        ],
        previews: [
          (component) => {
            summaryLines = component.render(100);
            component.handleInput("d");
            diffLines = component.render(100);
            component.handleInput("f");
            fullLines = component.render(100);
            component.handleInput("escape");
          },
          (component) => {
            rawAtSecondConfirm = readRole(path);
            component.handleInput("enter");
          },
        ],
      });
      const choosePreview = (title: string, options: string[]) => {
        previewCalls += 1;
        expect(title).toContain("Role configuration — preview-wizard");
        // The draft remains dirty both before the first preview and after Esc returns from it.
        expect(title).toContain("Modified: yes");
        expect(options).toContain(`${CONFIG_OPTION.tools}: find, ls`);
        const label = options.find((option) => option.startsWith(configPrefix("preview", "en")));
        if (!label) throw new Error(`Missing preview option in: ${options.join(" | ")}`);
        return label;
      };
      ctx.answer(
        "select",
        pickConfig(configPrefix("tools", "en"), "en"),
        choosePreview,
        choosePreview,
        pickReceiptBack("en"),
      );

      const result = await openRoleTarget(ctx as any, t.env, target, undefined, () => t.env);
      expect(result).toEqual({});
      expect(driver.invocations).toEqual(["tools", "preview", "preview"]);
      expect(driver.pending()).toEqual({ tools: 0, previews: 0 });

      const summary = summaryLines.join("\n");
      expect(summary).toContain("Preview — edit preview-wizard");
      expect(summary).toContain("[* Summary s]");
      expect(summary).toContain("Permissions preview: declared find, ls; effective find, ls");
      expect(summary).toContain("Press Enter to confirm and save, Esc to return and edit.");
      const diff = diffLines.join("\n");
      expect(diff).toContain("-tools: none");
      expect(diff).toContain("+tools: find, ls");
      expect(fullLines.join("\n")).toContain("tools: find, ls");
      // Esc from preview returned to the editor without writing anything.
      expect(rawAtSecondConfirm).toBe(initialRaw);
      expect(readRole(path)).not.toBe(initialRaw);
      const stored = await readStoredRole(t.env, roleName);
      expect(stored.doc.data.tools).toBe("find, ls");
      expect(stored.draft.fields.tools).toEqual({ mode: "selected", names: ["find", "ls"] });
      expect(stored.evaluation.permissions?.effectiveTools).toEqual(["find", "ls"]);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("cancels picker edits and dirty drafts without writing the role file", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const roleName = "cancel-role";
      const path = writeRole(t.env, "global", roleName, roleFixture(roleName, "read"));
      const initialRaw = readRole(path);
      const target = resolveRoleTarget(t.env, roleName, "global");
      const ctx = createScriptedCtx({ env: t.env });
      let pickerCalls = 0;
      const driver = installCustomDriver(ctx, {
        tools: [
          (component) => {
            pressDownTo(component, toolRowIndex("tool:find"));
            component.handleInput("space"); // would add find, but Esc cancels
            component.handleInput("escape");
          },
          (component) => {
            pressDownTo(component, toolRowIndex("tool:ls"));
            component.handleInput("space");
            component.handleInput("enter");
          },
        ],
      });
      ctx.answer(
        "select",
        pickConfig(configPrefix("tools", "en"), "en"),
        (title: string, options: string[]) => {
          pickerCalls += 1;
          expect(title).toContain("Role configuration — cancel-role");
          expect(title).toMatch(/Modified: no/);
          expect(options).toContain(`${CONFIG_OPTION.tools}: read`);
          const label = options.find((option) => option.startsWith(configPrefix("tools", "en")));
          if (!label) throw new Error(`Missing tools option in: ${options.join(" | ")}`);
          return label;
        },
        (title: string, options: string[]) => {
          expect(title).toContain("Role configuration — cancel-role");
          expect(title).toMatch(/Modified: yes/);
          expect(options).toContain(`${CONFIG_OPTION.tools}: ls, read`);
          const label = options.find((option) => option.startsWith(configPrefix("back", "en")));
          if (!label) throw new Error(`Missing back option in: ${options.join(" | ")}`);
          return label;
        },
        (title: string, options: string[]) => {
          expect(title).toContain("Unsaved changes");
          const discard = options.find((option) => option.startsWith("Discard changes"));
          if (!discard) throw new Error(`Missing discard option in: ${options.join(" | ")}`);
          return discard;
        },
      );

      const result = await openRoleTarget(ctx as any, t.env, target, undefined, () => t.env);
      expect(result).toEqual({});
      expect(pickerCalls).toBe(1);
      expect(driver.invocations).toEqual(["tools", "tools"]);
      expect(driver.pending()).toEqual({ tools: 0, previews: 0 });
      expect(readRole(path)).toBe(initialRaw);
      expect(sha256(readRole(path))).toBe(sha256(initialRaw));
      expect(ctx._calls.select.some((call) => call.title.includes("Unsaved changes"))).toBe(true);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });

  it("completes the guided new-role wizard with an explicit seven-tool save", async () => {
    const t = makeRoleTestEnv();
    const previousLanguage = getLanguage();
    try {
      setLanguage("en");
      const ctx = createScriptedCtx({ env: t.env });
      let previewLines: string[] = [];
      const driver = installCustomDriver(ctx, {
        tools: [selectAllSevenScript()],
        previews: [
          confirmPreviewScript((lines) => {
            previewLines = lines;
          }),
        ],
      });
      ctx.answer("input", "guided-seven", "guided seven role description");
      ctx.answer(
        "select",
        pickConfig(configPrefix("tools", "en"), "en"),
        pickConfig(configPrefix("preview", "en"), "en"),
        pickReceiptBack("en", "create"),
      );

      const result = await runNewRoleFlow(ctx as any, undefined, {
        initialScope: "global",
        resolveEnv: () => t.env,
      });
      expect(result).toEqual({});
      expect(driver.invocations).toEqual(["tools", "preview"]);
      expect(driver.pending()).toEqual({ tools: 0, previews: 0 });
      expect(ctx._calls.input.map((call) => call.title)).toEqual([
        expect.stringContaining("New role name"),
        expect.stringContaining("Description"),
      ]);
      expect(ctx._calls.select[0]?.title).toContain("Role configuration — guided-seven");
      const previewText = previewLines.join(" ").replace(/\s+/g, " ");
      expect(previewText).toContain("Operation: create");
      expect(previewText).toContain(
        `Permissions preview: declared ${ALL_SEVEN_EXPLICIT}; effective ${ALL_SEVEN_EXPLICIT}`,
      );

      const path = rolePath(t.env, "global", "guided-seven");
      expect(readRole(path)).not.toContain("tools: all");
      const stored = await readStoredRole(t.env, "guided-seven");
      expect(stored.doc.data.description).toBe("guided seven role description");
      expect(stored.doc.data.tools).toBe(ALL_SEVEN_EXPLICIT);
      expect(stored.evaluation.permissions?.declaredTools).toBe("list");
      expect([...(stored.evaluation.permissions?.effectiveTools ?? [])].sort()).toEqual(SEVEN_SORTED);
    } finally {
      setLanguage(previousLanguage);
      t.cleanup();
    }
  });
});
