import { describe, expect, it } from "vitest";
import { unlinkSync } from "node:fs";
import {
  RolePoolComponent,
  buildRoleRows,
  createRolePoolState,
  cycleScopeFilter,
  ensureRolePoolSelection,
  findTargetByKey,
  loadRolePoolSnapshot,
  reconcileRolePoolState,
  renderRolePoolLines,
  showRolePoolComponent,
} from "../src/ui/role-pool.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import { resolveRoleTarget } from "../src/forge/pool/role-target.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import {
  createScriptedCtx,
  makeRoleTestEnv,
  rolePath,
  writeRole,
} from "./role-test-helpers.js";

function role(description: string, body = "Body\n", extra = "") {
  return `---\ndescription: ${description}${extra}\n---\n\n${body}`;
}

function makeFakeTui(rows = 10) {
  return {
    terminal: { rows, columns: 80 },
    renders: 0,
    requestRender() {
      this.renders += 1;
    },
  };
}

describe("role pool rows and reconciliation", () => {
  it("lists project, global and builtin copies with stable keys, filters and searches", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "zeta", role("项目角色：长中文描述用于搜索", "B", "\ntools: read\n"));
      writeRole(t.env, "global", "zeta", role("global copy", "B", "\ntools: read, grep\n"));
      writeRole(t.env, "project", "alpha", role("alpha project", "B", "\nenabled: false\n"));
      writeRole(t.env, "global", "onlyglobal", "---\ndescription: [broken\n---\n");

      const snapshot = await loadRolePoolSnapshot(t.env);
      expect(snapshot.targets.some((target) => target.scope === "builtin")).toBe(true);
      const state = createRolePoolState();
      const rows = buildRoleRows(snapshot, state);
      expect(rows.every((row) => snapshot.targets.some((target) => target.key === row.key))).toBe(true);

      const zetaRows = rows.filter((row) => row.name === "zeta");
      expect(zetaRows.map((row) => row.scopeLabel)).toEqual(["Project", "Global"]);
      const projectZeta = zetaRows.find((row) => row.scopeLabel === "Project")!;
      const globalZeta = zetaRows.find((row) => row.scopeLabel === "Global")!;
      expect(projectZeta.statusLabel).toBe("active");
      expect(projectZeta.sourceLabel).toMatch(/^Project \(/);
      expect(globalZeta.statusLabel).toBe("shadowed");
      expect(globalZeta.shadowed).toBe(true);
      expect(projectZeta.modelLabel).toMatch(/inherit/);

      const alpha = rows.find((row) => row.name === "alpha")!;
      expect(alpha.enabled).toBe(false);
      expect(alpha.statusLabel).toBe("disabled");
      const broken = rows.find((row) => row.name === "onlyglobal")!;
      expect(broken.statusLabel).toBe("parse error");
      expect(broken.description).toBe("onlyglobal");

      const builtinExplore = rows.find((row) => row.name === "Explore")!;
      expect(builtinExplore.scopeLabel).toBe("Built-in");
      expect(builtinExplore.statusLabel).toBe("active");
      expect(builtinExplore.sourceLabel).toBe("Built-in");

      const chineseSearch = buildRoleRows(snapshot, createRolePoolState({ query: "项目角色" }));
      expect(chineseSearch.some((row) => row.name === "zeta" && row.scopeLabel === "Project")).toBe(true);
      expect(chineseSearch.every((row) => /zeta|项目角色/i.test(`${row.name} ${row.description}`))).toBe(true);

      const projectOnly = buildRoleRows(snapshot, createRolePoolState({ scopeFilter: "project" }));
      expect(projectOnly.every((row) => row.scopeLabel === "Project")).toBe(true);
      expect(projectOnly.every((row) => row.name !== "Explore")).toBe(true);
      const globalOnly = buildRoleRows(snapshot, createRolePoolState({ scopeFilter: "global" }));
      expect(globalOnly.every((row) => row.scopeLabel === "Global")).toBe(true);
      const builtinOnly = buildRoleRows(snapshot, createRolePoolState({ scopeFilter: "builtin" }));
      expect(builtinOnly.every((row) => row.scopeLabel === "Built-in")).toBe(true);
      expect(builtinOnly.some((row) => row.name === "Explore")).toBe(true);

      expect(cycleScopeFilter("all")).toBe("project");
      expect(cycleScopeFilter("project")).toBe("global");
      expect(cycleScopeFilter("global")).toBe("builtin");
      expect(cycleScopeFilter("builtin")).toBe("all");
      expect(findTargetByKey(snapshot, projectZeta.key)?.path).toBe(projectZeta.target.path);
      expect(findTargetByKey(snapshot, "missing-key")).toBeUndefined();
    } finally {
      t.cleanup();
    }
  });

  it("preserves selection across refresh and selects the neighbor after deletion", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "a", role("A"));
      writeRole(t.env, "project", "b", role("B"));
      writeRole(t.env, "project", "c", role("C"));
      const snapshot1 = await loadRolePoolSnapshot(t.env);
      const initial = createRolePoolState({ scopeFilter: "project" });
      const rows1 = buildRoleRows(snapshot1, initial);
      const bRow = rows1.find((row) => row.name === "b")!;
      let state = ensureRolePoolSelection(rows1, { ...initial, selectedKey: bRow.key });
      expect(state.selectedKey).toBe(bRow.key);

      // Refresh while selected still exists keeps state and scroll.
      const kept = reconcileRolePoolState(rows1, snapshot1, { ...state, scrollOffset: 1 });
      expect(kept.selectionLost).toBe(false);
      expect(kept.state.selectedKey).toBe(bRow.key);
      expect(kept.state.scrollOffset).toBe(1);

      // Delete current role; nearest surviving row is chosen.
      unlinkSync(rolePath(t.env, "project", "b"));
      const snapshot2 = await loadRolePoolSnapshot(t.env);
      const reconciled = reconcileRolePoolState(rows1, snapshot2, state);
      expect(reconciled.selectionLost).toBe(true);
      expect(reconciled.rows.some((row) => row.name === "b")).toBe(false);
      expect(reconciled.rows.find((row) => row.key === reconciled.state.selectedKey)?.name).toBe("c");
      expect(reconciled.state.query).toBe("");
      expect(reconciled.state.scopeFilter).toBe("project");

      // Other copies with the same name still present stay independently listed.
      writeRole(t.env, "global", "a", role("A global"));
      const snapshot3 = await loadRolePoolSnapshot(t.env);
      const rows3 = buildRoleRows(snapshot3, createRolePoolState());
      const globalA = rows3.find((row) => row.name === "a" && row.scopeLabel === "Global")!;
      state = { ...state, scopeFilter: "all", selectedKey: globalA.key };
      unlinkSync(rolePath(t.env, "project", "a"));
      const snapshot4 = await loadRolePoolSnapshot(t.env);
      const reconciled4 = reconcileRolePoolState(rows3, snapshot4, state);
      expect(reconciled4.selectionLost).toBe(false);
      expect(reconciled4.state.selectedKey).toBe(globalA.key);
      expect(reconciled4.rows.some((row) => row.key === globalA.key)).toBe(true);

      // Empty result clears selection.
      const empty = reconcileRolePoolState(reconciled4.rows, snapshot4, { ...state, query: "no-such-role" });
      expect(empty.rows).toEqual([]);
      expect(empty.selectionLost).toBe(true);
      expect(empty.state.selectedKey).toBeUndefined();
      expect(empty.state.scrollOffset).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  it("ensures a valid selection and never uses display labels as identity", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "same", role("P"));
      writeRole(t.env, "global", "same", role("G"));
      const snapshot = await loadRolePoolSnapshot(t.env);
      const rows = buildRoleRows(snapshot, createRolePoolState());
      const sameRows = rows.filter((row) => row.name === "same");
      expect(sameRows.length).toBe(2);
      expect(sameRows[0].key).not.toBe(sameRows[1].key);
      const ensured = ensureRolePoolSelection(rows, createRolePoolState({ selectedKey: "missing" }));
      expect(ensured.selectedKey).toBe(rows[0].key);
      const empty = ensureRolePoolSelection([], createRolePoolState({ selectedKey: rows[0].key, scrollOffset: 4 }));
      expect(empty.selectedKey).toBeUndefined();
      expect(empty.scrollOffset).toBe(0);
    } finally {
      t.cleanup();
    }
  });
});

describe("role pool rendering and component input", () => {
  it("renders narrow/CJK-safe lines, compact mode, empty state and non-selectable legend", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(
        t.env,
        "project",
        "长中文角色名称",
        role("这是一个很长的中文角色描述，用于验证窄终端下不会溢出或被错误截断", "B", "\ntools: read\n"),
      );
      const snapshot = await loadRolePoolSnapshot(t.env);
      const rows = buildRoleRows(snapshot, createRolePoolState({ scopeFilter: "project" }));
      const state = createRolePoolState({ selectedKey: rows[0].key, scopeFilter: "project" });
      for (const width of [80, 60, 40, 24]) {
        const lines = renderRolePoolLines({ title: "Role Pool", env: t.env, rows, state, height: 12, width });
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        if (width >= 60) expect(lines.some((line) => line.includes("legend is not selectable"))).toBe(true);
        if (width >= 60) {
          expect(lines.some((line) =>
            line.includes("Enter") && line.includes("n New") && line.includes("/ Search")
            && /t (?:Scope|Source)/.test(line) && line.includes("r Refresh") && line.includes("q Back")
          )).toBe(true);
        }
        if (width >= 40) expect(lines.some((line) => line.includes("n New"))).toBe(true);
      }
      const narrowComponent = new RolePoolComponent(
        makeFakeTui(24) as any,
        rows,
        state,
        () => {},
        { title: "Role Pool", env: t.env },
      );
      const narrowLines = narrowComponent.render(60);
      expect(narrowLines).toHaveLength(24);
      for (const line of narrowLines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
      const compact = renderRolePoolLines({ rows, state, height: 12, width: 60 }).join("\n");
      expect(compact).toContain("长中文角色名称");
      expect(compact).toContain("enabled");
      expect(compact).not.toContain("这是一个很长");

      const wide = renderRolePoolLines({ rows, state, height: 12, width: 140 }).join("\n");
      expect(wide).toContain("这是一个很长的中文角色描述");

      writeRole(t.env, "project", "searchable", role("needle description"));
      const searchState = createRolePoolState({ query: "NEEDLE" });
      const searchedRows = buildRoleRows(snapshot, searchState);
      expect(searchedRows).toHaveLength(0); // snapshot was loaded before creation
      const freshSnapshot = await loadRolePoolSnapshot(t.env);
      const foundRows = buildRoleRows(freshSnapshot, createRolePoolState({ query: "NEEDLE" }));
      expect(foundRows.map((row) => row.name)).toEqual(["searchable"]);
      const noMatch = renderRolePoolLines({
        rows: [],
        state: createRolePoolState({ query: "absent" }),
        height: 12,
        width: 90,
      }).join("\n");
      expect(noMatch).toContain('No roles match "absent"');
      expect(noMatch).toContain("n New role");
      expect(noMatch).toContain("/ Search");
      expect(noMatch).toContain("t Change source");
      expect(noMatch).toContain("r Refresh");
    } finally {
      t.cleanup();
    }
  });

  it("custom component moves selection/scroll and reports actions by stable key", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "a", role("A"));
      writeRole(t.env, "project", "b", role("B"));
      writeRole(t.env, "project", "c", role("C"));
      writeRole(t.env, "project", "d", role("D"));
      writeRole(t.env, "project", "e", role("E"));
      const snapshot = await loadRolePoolSnapshot(t.env);
      const rows = buildRoleRows(snapshot, createRolePoolState({ scopeFilter: "project" }));
      const tui = makeFakeTui(8); // viewport = height-4 = 4
      const actions: any[] = [];
      const component = new RolePoolComponent(
        tui as any,
        rows,
        createRolePoolState({ selectedKey: rows[0].key, scopeFilter: "project" }),
        (action: any) => actions.push(action),
        { title: "Role Pool", env: t.env },
      );
      component.render(60);
      for (let i = 0; i < 4; i++) component.handleInput("down");
      expect(component.render(60).some((line) => line.includes("2-5 of 5"))).toBe(true);
      component.handleInput("up");
      component.handleInput("enter");
      expect(actions[0]?.action).toBe("open");
      expect(actions[0]?.key).toBe(rows[3].key);
      expect(actions[0]?.selectedKey).toBe(rows[3].key);
      expect(tui.renders).toBeGreaterThan(0);
      // The legend is rendered but cannot become selected: end stops on last row.
      const endActions: any[] = [];
      const endComponent = new RolePoolComponent(
        makeFakeTui(8) as any,
        rows,
        createRolePoolState({ scopeFilter: "project" }),
        (action: any) => endActions.push(action),
      );
      endComponent.handleInput("end");
      endComponent.handleInput("down");
      endComponent.handleInput("enter");
      expect(endActions[0]?.key).toBe(rows[rows.length - 1].key);

      for (const [key, action] of [
        ["/", "search"],
        ["r", "refresh"],
        ["t", "scope"],
        ["n", "new"],
        ["escape", "back"],
      ] as const) {
        const result: any[] = [];
        const c = new RolePoolComponent(
          makeFakeTui(10) as any,
          rows,
          createRolePoolState({ selectedKey: rows[0].key, scrollOffset: 1 }),
          (a: any) => result.push(a),
        );
        c.handleInput(key);
        expect(result[0]?.action).toBe(action);
      }
      const emptyResult: any[] = [];
      const empty = new RolePoolComponent(
        makeFakeTui(10) as any,
        [],
        createRolePoolState(),
        (a: any) => emptyResult.push(a),
      );
      empty.handleInput("enter");
      expect(emptyResult).toEqual([]);
      empty.handleInput("escape");
      expect(emptyResult[0]).toEqual({ action: "back", scrollOffset: 0 });
    } finally {
      t.cleanup();
    }
  });

  it("fallback pool select maps rows by key and exposes empty-state actions", async () => {
    const t = makeRoleTestEnv();
    try {
      writeRole(t.env, "project", "pickme", role("Pick me"));
      const snapshot = await loadRolePoolSnapshot(t.env);
      const rows = buildRoleRows(snapshot, createRolePoolState());
      const ctx = createScriptedCtx({ env: t.env });
      const label = rows.map((row) => `${row.name} [${row.scopeLabel} · ${row.statusLabel}] — ${row.description}`)
        .find((entry) => entry.startsWith("pickme "))!;
      ctx.answer("select", label);
      const action = await showRolePoolComponent(ctx as any, {
        rows,
        state: createRolePoolState(),
        snapshot,
        title: "Role Pool",
      });
      expect(action?.action).toBe("open");
      if (action?.action === "open") {
        expect(rows.find((row) => row.key === action.key)?.name).toBe("pickme");
      }
      expect(ctx._calls.select[0].options.length).toBe(rows.length + 5);
      expect(ctx._calls.select[0].options.slice(rows.length)).toEqual([
        "New role",
        "Search",
        "Change source",
        "Refresh",
        "Back",
      ]);
      expect(ctx._calls.select[0].options.some((option: string) => option.includes("legend"))).toBe(false);

      // A cancelled custom page must not reopen as a standard select.
      const cancelledCtx = createScriptedCtx({ env: t.env, custom: async () => undefined });
      expect(await showRolePoolComponent(cancelledCtx as any, {
        rows, state: createRolePoolState(), snapshot, title: "Role Pool",
      })).toBeUndefined();
      expect(cancelledCtx._calls.select).toHaveLength(0);

      // Explicit RPC uses the standard selector even if custom is exposed.
      const rpcCtx = createScriptedCtx({ env: t.env, custom: async () => { throw new Error("custom called in RPC"); } });
      (rpcCtx as any).mode = "rpc";
      rpcCtx.answer("select", label);
      expect((await showRolePoolComponent(rpcCtx as any, {
        rows, state: createRolePoolState(), snapshot, title: "Role Pool",
      }))?.action).toBe("open");
      expect(rpcCtx._calls.select[0].options).toHaveLength(rows.length + 5);

      const emptyCtx = createScriptedCtx({ env: t.env });
      emptyCtx.answer("select", "New role");
      expect((await showRolePoolComponent(emptyCtx as any, {
        rows: [],
        state: createRolePoolState(),
        snapshot,
      }))?.action).toBe("new");
      emptyCtx.answer("select", "Search");
      expect((await showRolePoolComponent(emptyCtx as any, {
        rows: [],
        state: createRolePoolState(),
        snapshot,
      }))?.action).toBe("search");
      emptyCtx.answer("select", "Back");
      expect((await showRolePoolComponent(emptyCtx as any, {
        rows: [],
        state: createRolePoolState(),
        snapshot,
      }))?.action).toBe("back");

      setLanguage("zh");
      try {
        const zhCtx = createScriptedCtx({ env: t.env });
        zhCtx.answer("select", "新建角色");
        expect((await showRolePoolComponent(zhCtx as any, {
          rows: [],
          state: createRolePoolState(),
          snapshot,
        }))?.action).toBe("new");
        expect(zhCtx._calls.select[0].options).toEqual(["新建角色", "搜索", "切换来源", "刷新", "返回"]);
      } finally {
        resetLanguage();
      }
    } finally {
      t.cleanup();
    }
  });
});
