import { describe, expect, it } from "vitest";
import { getLanguage, setLanguage } from "../src/i18n.js";
import {
  ChecklistComponent,
  createChecklistState,
  createPermissionPickerState,
  createToolsPickerState,
  ensureChecklistVisible,
  moveChecklistFocus,
  movePermissionFocus,
  moveToolPickerFocus,
  permissionPickerRows,
  renderChecklistLines,
  runPermissionPicker,
  runToolsPicker,
  selectableToolRowIndexes,
  toDraftTools,
  toggleChecklistItem,
  togglePermissionRow,
  toggleToolPickerRow,
  toolsPickerRows,
} from "../src/ui/role-multiselect.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import { createScriptedCtx, makeRoleTestEnv } from "./role-test-helpers.js";

function makeFakeTui(rows = 12) {
  return {
    terminal: { rows, columns: 80 },
    renders: 0,
    requestRender() {
      this.renders += 1;
    },
  };
}

function driveCustom(
  ctx: any,
  driver: (component: any, call: number, tui: ReturnType<typeof makeFakeTui>) => void,
): ReturnType<typeof makeFakeTui> {
  const tui = makeFakeTui();
  let call = 0;
  ctx.ui.custom = async (factory: any) =>
    await new Promise((resolve) => {
      const invocation = call++;
      const component = factory(tui, {}, {}, (value: any) => resolve(value));
      driver(component, invocation, tui);
    });
  return tui;
}

describe("Checklist state and component", () => {
  const items = [
    { key: "a", label: "Alpha", checked: true },
    { key: "b", label: "Beta — 中文长标签", disabled: true, disabledReason: "not available" },
    { key: "c", label: "Gamma" },
    { key: "r1", label: "Radio One", radioGroup: "r" },
    { key: "r2", label: "Radio Two", radioGroup: "r" },
    { key: "d", label: "Delta" },
    { key: "e", label: "Epsilon" },
    { key: "f", label: "Zeta" },
  ];

  it("creates focus from checked items and supports missing focusKey fallback", () => {
    const state = createChecklistState(items);
    expect(state.selected).toEqual(["a"]);
    expect(state.focusIndex).toBe(0);
    expect(state.focusKey).toBe("a");
    const focused = createChecklistState(items, { focusKey: "c", selected: ["c"] });
    expect(focused.focusIndex).toBe(2);
    expect(focused.focusKey).toBe("c");
    expect(focused.selected).toEqual(["c"]);
    const missing = createChecklistState(items, { focusKey: "nope" });
    expect(missing.focusIndex).toBe(0);
    expect(missing.focusKey).toBe("a");
  });

  it("moves focus with clamping and keeps scroll offset so focus stays visible", () => {
    let state = createChecklistState(items);
    state = moveChecklistFocus(state, -1);
    expect(state.focusIndex).toBe(0);
    state = moveChecklistFocus(state, 4);
    expect(state.focusIndex).toBe(4);
    expect(state.focusKey).toBe("r2");
    state = moveChecklistFocus(state, 100);
    expect(state.focusIndex).toBe(items.length - 1);
    const small = ensureChecklistVisible(state, 3);
    expect(small.scrollOffset).toBe(items.length - 3);
    const back = ensureChecklistVisible(moveChecklistFocus(state, -100), 3);
    expect(back.scrollOffset).toBe(0);
    expect(ensureChecklistVisible(state, 100).scrollOffset).toBe(0);
  });

  it("toggles checkboxes, radio groups and ignores disabled items", () => {
    let state = createChecklistState(items);
    const toggled = toggleChecklistItem(state, "c");
    expect(toggled.selected).toEqual(["a", "c"]);
    expect(toggled.focusKey).toBe("c");
    expect(toggleChecklistItem(toggled, "c").selected).toEqual(["a"]);
    expect(toggleChecklistItem(toggled, "b")).toBe(toggled);
    expect(toggleChecklistItem(toggled, "missing")).toBe(toggled);
    const radio1 = toggleChecklistItem(toggled, "r1");
    expect(radio1.selected).toContain("r1");
    const radio2 = toggleChecklistItem(radio1, "r2");
    expect(radio2.selected).toContain("r2");
    expect(radio2.selected).not.toContain("r1");
    const radioSame = toggleChecklistItem(radio2, "r2");
    expect(radioSame.selected).toContain("r2");
    expect(radioSame.selected).not.toContain("r1");
  });

  it("renders bounded widths, disabled reasons, scroll ranges and wrapped status/help", () => {
    const state = createChecklistState(items, { focusKey: "d" });
    const lines = renderChecklistLines(state, {
      title: "选择角色权限 — very long title that should be truncated cleanly",
      help: "帮助：上下移动 空格选择 回车确认 Esc 返回 — long help line wraps within narrow width",
      status: "已选 2 项",
      height: 8,
      width: 32,
    });
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(32);
    expect(lines.some((line) => line.includes("of 8 (PgUp/PgDn)"))).toBe(true);
    const wide = renderChecklistLines(state, {
      title: "Pick",
      status: "已选 2 项",
      height: 12,
      width: 64,
    });
    expect(wide.some((line) => line.includes("Beta") && line.includes("[not available]"))).toBe(true);
    expect(lines.some((line) => line.includes("已选 2 项"))).toBe(true);
    expect(lines.some((line) => line.includes("帮助："))).toBe(true);
    const empty = renderChecklistLines(createChecklistState([]), {
      title: "Empty",
      height: 8,
      width: 24,
    });
    expect(empty.some((line) => line.includes("(no options)"))).toBe(true);
    for (const line of empty) expect(visibleWidth(line)).toBeLessThanOrEqual(24);
  });

  it("component handles navigation, toggling, submit and escape", () => {
    let outcome: any;
    let renders = 0;
    const tui: any = {
      terminal: { rows: 10, columns: 60 },
      requestRender: () => { renders += 1; },
    };
    const component = new ChecklistComponent(
      tui,
      createChecklistState(items),
      "Pick",
      "help",
      (result: any) => { outcome = result; },
      "status",
    );
    component.handleInput("down");
    component.handleInput("space");
    component.handleInput("down");
    component.handleInput("space");
    component.handleInput("down");
    component.handleInput("space");
    const rendered = component.render(40);
    for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    component.render(40);
    component.handleInput("enter");
    expect(outcome).toEqual({ selected: ["a", "c", "r1"], focusKey: "r1", scrollOffset: 0 });
    expect(renders).toBeGreaterThan(0);

    let cancelled: any = "sentinel";
    const cancelComponent = new ChecklistComponent(
      tui,
      createChecklistState(items),
      "Pick",
      undefined,
      (result: any) => { cancelled = result; },
    );
    cancelComponent.handleInput("escape");
    expect(cancelled).toBeUndefined();
    cancelComponent.handleInput("down");
    expect(cancelled).toBeUndefined();
  });
});

describe("Tools picker", () => {
  it("derives modes from drafts and never emits tools: all", () => {
    expect(createToolsPickerState({ mode: "default", names: [] })).toMatchObject({ mode: "default", names: [] });
    expect(createToolsPickerState({ mode: "none", names: [] })).toMatchObject({ mode: "none", names: [] });
    expect(createToolsPickerState({ mode: "selected", names: ["*"] })).toMatchObject({ mode: "wildcard", names: ["*"] });
    expect(createToolsPickerState({ mode: "selected", names: ["none"] })).toMatchObject({ mode: "none", names: [] });
    const invalid = createToolsPickerState({ mode: "selected", names: ["all"] });
    expect(invalid.mode).toBe("invalid");
    expect(invalid.invalidValue).toBe("all");
    expect(toDraftTools(invalid)).toEqual({ mode: "selected", names: ["all"] });
    expect(toDraftTools(createToolsPickerState({ mode: "selected", names: ["grep", "read", "read"] })))
      .toEqual({ mode: "selected", names: ["grep", "read"] });
    expect(toDraftTools({ mode: "selected", names: [] })).toEqual({ mode: "none", names: [] });
    expect(toDraftTools({ mode: "wildcard", names: [] })).toEqual({ mode: "selected", names: ["*"] });
  });

  it("builds selectable rows, skips non-selectable info rows, and toggles modes/tools", () => {
    let state = createToolsPickerState({ mode: "invalid", names: ["all"] });
    const rows = toolsPickerRows(state);
    expect(rows.some((row) => row.key === "mode:invalid" && !row.selectable)).toBe(true);
    expect(selectableToolRowIndexes(rows)).not.toContain(rows.findIndex((row) => row.key === "mode:invalid"));
    let moved = moveToolPickerFocus(state, 3);
    expect(toolsPickerRows(state)[moved.focusIndex].selectable).toBe(true);
    expect(toolsPickerRows(state)[moved.focusIndex].key).toBe("tool:read");

    state = toggleToolPickerRow(state, 0);
    expect(state).toMatchObject({ mode: "default", names: [] });
    state = toggleToolPickerRow(state, 2);
    expect(state).toMatchObject({ mode: "wildcard", names: ["*"] });
    state = toggleToolPickerRow(state, 3);
    expect(state.mode).toBe("selected");
    expect(state.names).toEqual(["read"]);
    const bashIndex = toolsPickerRows(state).findIndex((row) => row.key === "tool:bash");
    state = toggleToolPickerRow(state, bashIndex);
    expect(state.names).toEqual(["bash", "read"]);
    state = toggleToolPickerRow(state, 3);
    state = toggleToolPickerRow(state, bashIndex);
    expect(state).toMatchObject({ mode: "none", names: [] });
  });

  it("fallback select maps tools and cancel to undefined", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", "bash");
      expect(await runToolsPicker(ctx as any, { mode: "default", names: [] })).toEqual({ mode: "selected", names: ["bash"] });
      ctx.answer("select", "None");
      expect(await runToolsPicker(ctx as any, { mode: "default", names: [] })).toEqual({ mode: "none", names: [] });
      ctx.answer("select", "Default (all built-in tools)");
      expect(await runToolsPicker(ctx as any, { mode: "none", names: [] })).toEqual({ mode: "default", names: [] });
      ctx.answer("select", "Cancel");
      expect(await runToolsPicker(ctx as any, { mode: "default", names: [] })).toBeUndefined();
    } finally {
      t.cleanup();
    }
  });

  it("custom picker keeps focus on selectable rows and submits sorted concrete selection", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      let rendered: string[] = [];
      const tui = driveCustom(ctx as any, (component, call, fakeTui) => {
        if (call > 0) return;
        component.handleInput("down");
        component.handleInput("down");
        component.handleInput("down");
        rendered = component.render(44);
        component.handleInput("space");
        component.handleInput("down");
        component.handleInput("down");
        component.handleInput("space");
        component.render(44);
        component.handleInput("enter");
        expect(fakeTui.renders).toBeGreaterThan(0);
      });
      const result = await runToolsPicker(ctx as any, { mode: "selected", names: ["bash"] }, { title: "Tools" });
      expect(result).toEqual({ mode: "selected", names: ["bash", "edit", "read"] });
      for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(44);
      expect(rendered.some((line) => line.includes("Tools"))).toBe(true);
      expect(tui.renders).toBeGreaterThan(0);
      expect(ctx._calls.notify).toEqual([]);

      const cancelCtx = createScriptedCtx({ env: t.env });
      driveCustom(cancelCtx as any, (component, call) => {
        if (call === 0) component.handleInput("escape");
      });
      expect(await runToolsPicker(cancelCtx as any, { mode: "default", names: [] })).toBeUndefined();
    } finally {
      t.cleanup();
    }
  });

  it("renders a full-height 60-column tools picker with visible mode and key help", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      let rendered: string[] = [];
      const tui: any = { terminal: { rows: 24, columns: 60 }, requestRender() {} };
      ctx.ui.custom = async (factory: any) =>
        await new Promise((resolve) => {
          const component = factory(tui, {}, {}, (value: any) => resolve(value));
          rendered = component.render(60);
          component.handleInput("escape");
        });
      expect(await runToolsPicker(ctx as any, { mode: "selected", names: ["read"] }, { title: "Tools — permissions" })).toBeUndefined();
      expect(rendered).toHaveLength(24);
      for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
      expect(rendered.some((line) => line.includes("Mode: selected (read)"))).toBe(true);
      expect(rendered.some((line) => line.includes("Esc cancel (draft unchanged)"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });

  // unify-tools-and-permission-modes 2.2: the picker exposes the full
  // seven-tool directory in both languages, selections round-trip through
  // draft tools (save → reopen shows the same state), and the cancel,
  // none, default, wildcard and explicit paths keep their semantics.
  describe("seven-tool picker and save round-trip (2.2)", () => {
    const SEVEN = ["bash", "edit", "find", "grep", "ls", "read", "write"];

    it("lists exactly the seven built-in tool rows in English and Chinese", () => {
      const previous = getLanguage();
      try {
        setLanguage("en");
        const en = toolsPickerRows(createToolsPickerState({ mode: "default", names: [] }));
        const enTools = en.filter((row) => row.key.startsWith("tool:")).map((row) => row.key.slice("tool:".length)).sort();
        expect(enTools).toEqual(SEVEN);
        expect(new Set(enTools).size).toBe(7);
        expect(en.some((row) => row.label.includes("Default — all built-in tools"))).toBe(true);

        setLanguage("zh");
        const zh = toolsPickerRows(createToolsPickerState({ mode: "default", names: [] }));
        const zhTools = zh.filter((row) => row.key.startsWith("tool:")).map((row) => row.key.slice("tool:".length)).sort();
        expect(zhTools).toEqual(SEVEN);
        expect(zh.some((row) => row.label.includes("默认 — 所有内置工具"))).toBe(true);
        expect(zh.some((row) => row.label.includes("无 — 不使用内置工具"))).toBe(true);
        expect(zh.some((row) => row.label.includes("通配 — 所有内置工具"))).toBe(true);
        for (const tool of SEVEN) {
          expect(zh.some((row) => row.key === `tool:${tool}` && row.label === tool)).toBe(true);
        }
      } finally {
        setLanguage(previous);
      }
    });

    it("round-trips each selection mode through draft tools (reopen shows same state)", () => {
      // default → default
      expect(toDraftTools(createToolsPickerState({ mode: "default", names: [] }))).toEqual({ mode: "default", names: [] });
      expect(createToolsPickerState({ mode: "default", names: [] }).mode).toBe("default");
      // none → none
      expect(toDraftTools(createToolsPickerState({ mode: "none", names: [] }))).toEqual({ mode: "none", names: [] });
      expect(createToolsPickerState({ mode: "none", names: [] }).mode).toBe("none");
      // wildcard stored as tools: '*' → reopened as wildcard
      const wildcard = toDraftTools(createToolsPickerState({ mode: "wildcard", names: ["*"] }));
      expect(wildcard).toEqual({ mode: "selected", names: ["*"] });
      expect(createToolsPickerState(wildcard)).toMatchObject({ mode: "wildcard", names: ["*"] });
      // explicit four-tool read-only set → reopened with identical sorted names
      const explicit = { mode: "selected" as const, names: ["ls", "read", "find", "grep"] };
      const saved = toDraftTools(createToolsPickerState(explicit));
      expect(saved).toEqual({ mode: "selected", names: ["find", "grep", "ls", "read"] });
      const reopened = createToolsPickerState(saved);
      expect(reopened.mode).toBe("selected");
      expect(reopened.names).toEqual(["find", "grep", "ls", "read"]);
      const mixed = { mode: "selected" as const, names: ["*", "my_ext_tool"] };
      const wildcardPlus = createToolsPickerState(mixed);
      expect(toDraftTools(wildcardPlus)).toEqual(mixed);
      const explicitRead = toggleToolPickerRow(wildcardPlus, 3);
      expect(toDraftTools(explicitRead)).toEqual({ mode: "selected", names: ["my_ext_tool", "read"] });
      expect(toDraftTools(toggleToolPickerRow(explicitRead, 2))).toEqual(mixed);
      // legacy explicit five-tool list reopens unchanged (no widening);
      // picker keeps insertion order, the saved draft is sorted.
      const legacyNames = ["read", "bash", "edit", "write", "grep"];
      const legacy = createToolsPickerState({ mode: "selected", names: legacyNames });
      expect(legacy.mode).toBe("selected");
      expect(legacy.names).toEqual(legacyNames);
      expect(toDraftTools(legacy)).toEqual({ mode: "selected", names: ["bash", "edit", "grep", "read", "write"] });
    });

    it("explicit all-select toggling every tool row yields the full directory once", () => {
      let state = createToolsPickerState({ mode: "none", names: [] });
      const rows = toolsPickerRows(state);
      for (let index = 0; index < rows.length; index++) {
        if (rows[index].key.startsWith("tool:")) state = toggleToolPickerRow(state, index);
      }
      expect(state.mode).toBe("selected");
      expect(state.names.slice().sort()).toEqual(SEVEN);
      expect(new Set(state.names).size).toBe(7);
    });

    it("cancel keeps the draft untouched in both scripted and custom pickers", async () => {
      const t = makeRoleTestEnv();
      try {
        const scripted = createScriptedCtx({ env: t.env });
        scripted.answer("select", "Cancel");
        expect(await runToolsPicker(scripted as any, { mode: "selected", names: ["read"] })).toBeUndefined();

        const custom = createScriptedCtx({ env: t.env });
        driveCustom(custom as any, (component) => {
          component.handleInput("space"); // toggles a row
          component.handleInput("escape"); // then cancels
        });
        expect(await runToolsPicker(custom as any, { mode: "selected", names: ["read"] })).toBeUndefined();
      } finally {
        t.cleanup();
      }
    });
  });
});

describe("Permission picker", () => {
  it("keeps all controls visible with a long selected list in a short dock", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      const names = Array.from({length: 50}, (_,i) => `very-long-skill-name-${i}`);
      let rendered: string[] = [];
      ctx.ui.custom = async (factory: any) => new Promise(resolve => {
        const component = factory({terminal:{rows:8,columns:48},requestRender(){}}, {}, {}, resolve);
        rendered = component.render(48);
        component.handleInput("escape");
      });
      expect(await runPermissionPicker(ctx as any, {field:"skills",initial:{mode:"selected",names},discovered:names})).toBeUndefined();
      expect(rendered.length).toBeLessThanOrEqual(8);
      for (const key of ["Space", "Enter", "Esc"]) expect(rendered.join(" ")).toContain(key);
    } finally { t.cleanup(); }
  });

  it("creates states, shows not-discovered entries, skips info rows and toggles", () => {
    let state = createPermissionPickerState({ mode: "selected", names: ["b", "a", "a"] });
    expect(state.permission).toEqual({ mode: "selected", names: ["a", "b"] });
    expect(createPermissionPickerState({ mode: "selected", names: ["  "] }).permission).toEqual({ mode: "disabled", names: [] });

    const rows = permissionPickerRows(state, {
      field: "skills",
      discovered: ["a", "ghost"],
      notFound: ["b"],
      unavailableNote: "Skills directories could not be verified.",
    });
    expect(rows[0]).toMatchObject({ key: "mode:inherit", selectable: true });
    expect(rows.find((r) => r.key === "info:unavailable")?.selectable).toBe(false);
    expect(rows.find((r) => r.key === "entry:a")?.detail).toBeUndefined();
    expect(rows.find((r) => r.key === "entry:b")?.detail).toMatch(/not discovered/);
    expect(rows.find((r) => r.key === "action:add")?.label).toMatch(/Add skill name/);

    const infoIndex = rows.findIndex((r) => r.key === "info:unavailable");
    let moved = movePermissionFocus({ ...state, focusIndex: infoIndex - 1 }, rows, 1);
    expect(moved.focusIndex).toBeGreaterThan(infoIndex);
    expect(rows[moved.focusIndex].selectable).toBe(true);
    const checkedIndex = rows.findIndex((r) => r.key === "entry:ghost");
    const toggled = togglePermissionRow(state, rows[checkedIndex]).state;
    expect(toggled.permission.names).toEqual(["a", "b", "ghost"]);
    const toggledOff = togglePermissionRow(toggled, rows[checkedIndex]).state;
    expect(toggledOff.permission.names).toEqual(["a", "b"]);
    const added = togglePermissionRow(state, rows.find((r) => r.key === "action:add")!);
    expect(added.addRequested).toBe(true);
    const inheritRow = rows.find((r) => r.key === "mode:inherit")!;
    expect(togglePermissionRow(state, inheritRow).state.permission).toEqual({ mode: "inherit", names: [] });

    const extRows = permissionPickerRows(createPermissionPickerState({ mode: "inherit", names: [] }), {
      field: "extensions",
      discovered: [],
    });
    expect(extRows.some((r) => r.key === "info:none" && !r.selectable)).toBe(true);
  });

  it("fallback picker covers inherit/disabled/selected/cancel", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      ctx.answer("select", "Inherit (default)");
      expect(await runPermissionPicker(ctx as any, { field: "skills", initial: { mode: "disabled", names: [] }, discovered: ["s1"] }))
        .toEqual({ mode: "inherit", names: [] });
      ctx.answer("select", "Disabled (false)");
      expect(await runPermissionPicker(ctx as any, { field: "skills", initial: { mode: "inherit", names: [] }, discovered: [] }))
        .toEqual({ mode: "disabled", names: [] });
      ctx.answer("select", "Selected: s1");
      expect(await runPermissionPicker(ctx as any, { field: "skills", initial: { mode: "inherit", names: [] }, discovered: ["s1"] }))
        .toEqual({ mode: "selected", names: ["s1"] });
      ctx.answer("select", "Cancel");
      expect(await runPermissionPicker(ctx as any, { field: "extensions", initial: { mode: "inherit", names: [] }, discovered: [] }))
        .toBeUndefined();
    } finally {
      t.cleanup();
    }
  });

  it("custom picker navigates past info rows, toggles entries, and adds names via input loop", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      let sawInfoNonSelectable = false;
      let narrowLines: string[] = [];
      const tui = driveCustom(ctx as any, (component, call) => {
        if (call > 0) return;
        const before = component.render(30);
        narrowLines = before;
        sawInfoNonSelectable = before.some((line: string) => line.includes("[-]"));
        component.handleInput("down"); // disabled mode
        component.handleInput("down"); // skips info -> ghost
        component.handleInput("space"); // add ghost
        component.handleInput("down"); // skill-a
        component.handleInput("down"); // skill-b
        component.handleInput("space"); // add skill-b
        component.handleInput("enter");
      });
      const result = await runPermissionPicker(ctx as any, {
        field: "skills",
        initial: { mode: "selected", names: ["skill-a"] },
        discovered: ["skill-a", "skill-b"],
        notFound: ["ghost"],
        unavailableNote: "Skills directory unreadable.",
      });
      expect(result?.mode).toBe("selected");
      expect(result?.names).toEqual(expect.arrayContaining(["ghost", "skill-a", "skill-b"]));
      expect(sawInfoNonSelectable).toBe(true);
      for (const line of narrowLines) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
      expect(tui.renders).toBeGreaterThan(0);

      // Add via input, then submit on second invocation.
      const addCtx = createScriptedCtx({ env: t.env });
      addCtx.answer("input", "skill-c, skill-d");
      driveCustom(addCtx as any, (component, call) => {
        if (call === 0) {
          for (let i = 0; i < 8; i++) component.handleInput("down");
          component.handleInput("enter");
        } else {
          component.handleInput("enter");
        }
      });
      const added = await runPermissionPicker(addCtx as any, {
        field: "skills",
        initial: { mode: "inherit", names: [] },
        discovered: ["skill-a"],
      });
      expect(added).toEqual({ mode: "selected", names: ["skill-c", "skill-d"] });
      expect(addCtx._calls.input.some((call: any) => /Add skill name/.test(call.title))).toBe(true);

      const cancelCtx = createScriptedCtx({ env: t.env });
      driveCustom(cancelCtx as any, (component, call) => {
        if (call === 0) component.handleInput("escape");
      });
      expect(await runPermissionPicker(cancelCtx as any, {
        field: "extensions",
        initial: { mode: "inherit", names: [] },
        discovered: [],
      })).toBeUndefined();
    } finally {
      t.cleanup();
    }
  });

  it("renders a full-height 60-column skill picker with visible selection and key help", async () => {
    const t = makeRoleTestEnv();
    try {
      const ctx = createScriptedCtx({ env: t.env });
      let rendered: string[] = [];
      const tui: any = { terminal: { rows: 24, columns: 60 }, requestRender() {} };
      ctx.ui.custom = async (factory: any) =>
        await new Promise((resolve) => {
          const component = factory(tui, {}, {}, (value: any) => resolve(value));
          rendered = component.render(60);
          component.handleInput("escape");
        });
      expect(await runPermissionPicker(ctx as any, {
        field: "skills",
        initial: { mode: "selected", names: ["alpha-skill"] },
        discovered: ["alpha-skill", "beta-skill"],
      })).toBeUndefined();
      expect(rendered).toHaveLength(24);
      for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
      expect(rendered.some((line) => line.includes("Selected: alpha-skill"))).toBe(true);
      expect(rendered.some((line) => line.includes("Esc cancel"))).toBe(true);
    } finally {
      t.cleanup();
    }
  });
});
