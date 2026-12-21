/**
 * Role pool list state and custom list surface.
 *
 * Selection is keyed by stable RoleTarget identity (never by a rendered
 * label). Refresh rebuilds from disk, preserves query/scope and a still
 * existing selection, and never reorders rows based on cursor memory.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ModelRegistry } from "../model-resolver.js";
import {
  buildRoleEffectiveViews,
  effectiveSourceLabel,
  type RoleEffectiveView,
} from "../forge/pool/role-effective.js";
import {
  displayRoleScope,
  listRoleTargets,
  roleTargetKey,
  type RoleEnvironment,
  type RoleScope,
  type RoleTarget,
} from "../forge/pool/role-target.js";
import {
  type Component,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./tui-shim.js";
import { isExplicitNonTui } from "./host-capability.js";
import { t as localize } from "../i18n.js";

export type RoleScopeFilter = "all" | RoleScope;

export interface RolePoolState {
  query: string;
  scopeFilter: RoleScopeFilter;
  selectedKey?: string;
  scrollOffset: number;
}

export interface RoleRow {
  key: string;
  target: RoleTarget;
  view?: RoleEffectiveView;
  name: string;
  scopeLabel: string;
  description: string;
  enabled: boolean;
  statusLabel: string;
  sourceLabel: string;
  modelLabel: string;
  shadowed: boolean;
}

export interface RolePoolSnapshot {
  env: RoleEnvironment;
  targets: RoleTarget[];
  views: RoleEffectiveView[];
}

export function createRolePoolState(initial: Partial<RolePoolState> = {}): RolePoolState {
  return {
    query: initial.query ?? "",
    scopeFilter: initial.scopeFilter ?? "all",
    ...(initial.selectedKey ? { selectedKey: initial.selectedKey } : {}),
    scrollOffset: initial.scrollOffset ?? 0,
  };
}

export async function loadRolePoolSnapshot(
  env: RoleEnvironment,
  modelRegistry?: ModelRegistry,
): Promise<RolePoolSnapshot> {
  const targets = listRoleTargets(env);
  const views = await buildRoleEffectiveViews(env, modelRegistry, targets);
  return { env, targets, views };
}

function descriptionFor(target: RoleTarget, view?: RoleEffectiveView): string {
  if (view?.document?.valid && typeof view.document.data.description === "string") {
    return view.document.data.description;
  }
  if (view?.config?.description) return view.config.description;
  if (target.builtinConfig?.description) return target.builtinConfig.description;
  if (target.issue) return localize(`Unavailable: ${target.issue}`, `不可用：${target.issue}`);
  return target.exists ? localize("(no description)", "（无描述）") : localize("(not created)", "（尚未创建）");
}

function modelLabelFor(view?: RoleEffectiveView): string {
  if (!view) return localize("model: unknown", "模型：未知");
  const cap = view.modelCapability;
  if (cap.status === "inherit") {
    if (view.thinkingCapability.value) return localize(`model: inherit · thinking: ${view.thinkingCapability.value}`, `模型：继承 · 推理：${view.thinkingCapability.value}`);
    return localize("model: inherit", "模型：继承");
  }
  const ref = cap.modelRef ?? "?";
  if (cap.status === "available") return localize(`model: ${ref}${view.thinkingCapability.value ? ` · thinking: ${view.thinkingCapability.value}` : ""}`, `模型：${ref}${view.thinkingCapability.value ? ` · 推理：${view.thinkingCapability.value}` : ""}`);
  return localize(`model: ${ref} (${cap.status})`, `模型：${ref}（${cap.status === "unavailable" ? "不可用" : cap.status === "invalid" ? "无效" : "未验证"}）`);
}

const STATUS_ZH: Record<string, string> = {
  "parse error": "解析错误",
  "disabled": "已停用",
  "active": "生效中",
  "shadowed": "被遮蔽",
  "blocked": "被阻塞",
  "not loaded": "未加载",
  "unknown": "未知",
  "not created": "尚未创建",
};

function displayStatusLabel(label: string): string {
  return localize(label, STATUS_ZH[label] ?? label);
}

export function buildRoleRows(snapshot: RolePoolSnapshot, state: RolePoolState): RoleRow[] {
  const query = state.query.trim().toLowerCase();
  const rows: RoleRow[] = [];
  for (const target of snapshot.targets) {
    if (state.scopeFilter !== "all" && target.scope !== state.scopeFilter) continue;
    const view = snapshot.views.find((entry) => entry.target.key === target.key);
    const name = target.roleName;
    const description = descriptionFor(target, view);
    if (query) {
      const haystack = `${name}\n${description}`.toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    const scopeLabel = displayRoleScope(target.scope);
    const enabled = view?.enabled ?? false;
    const statusLabel = view
      ? (view.parseErrors.length > 0
          ? "parse error"
          : !enabled
            ? "disabled"
            : view.active && !view.effectiveBlocked
              ? "active"
              : view.shadowed
                ? "shadowed"
                : view.active
                  ? "blocked"
                  : "not loaded")
      : target.exists ? "unknown" : "not created";
    const familyActive = snapshot.views.find(
      (entry) =>
        entry.active && entry.target.roleName.toLowerCase() === target.roleName.toLowerCase(),
    );
    const sourceLabel = familyActive?.effectiveSource
      ? effectiveSourceLabel(familyActive)
      : view?.effectiveSource
        ? effectiveSourceLabel(view)
        : target.hasBuiltin
          ? localize("Built-in (available)", "内置（可用）")
          : localize("none", "无");
    rows.push({
      key: target.key,
      target,
      ...(view ? { view } : {}),
      name,
      scopeLabel,
      description,
      enabled,
      statusLabel,
      sourceLabel,
      modelLabel: modelLabelFor(view),
      shadowed: view?.shadowed ?? false,
    });
  }
  return rows;
}

/**
 * Reconcile list state after a refresh while preserving query and scope.
 * If the selected target disappeared, pick the nearest surviving row from
 * the old visible neighbor instead of silently jumping to the top.
 */
export function reconcileRolePoolState(
  previousRows: RoleRow[],
  snapshot: RolePoolSnapshot,
  state: RolePoolState,
): { state: RolePoolState; rows: RoleRow[]; selectionLost: boolean } {
  const rows = buildRoleRows(snapshot, state);
  if (rows.length === 0) {
    return {
      state: { ...state, selectedKey: undefined, scrollOffset: 0 },
      rows,
      selectionLost: state.selectedKey !== undefined,
    };
  }
  if (state.selectedKey && rows.some((row) => row.key === state.selectedKey)) {
    return { state, rows, selectionLost: false };
  }
  let nextKey = rows[0].key;
  if (state.selectedKey) {
    const oldIndex = previousRows.findIndex((row) => row.key === state.selectedKey);
    if (oldIndex >= 0) {
      const candidate = rows[Math.min(oldIndex, rows.length - 1)];
      if (candidate) nextKey = candidate.key;
    }
  }
  return {
    state: { ...state, selectedKey: nextKey },
    rows,
    selectionLost: state.selectedKey !== undefined && state.selectedKey !== nextKey,
  };
}

function rowText(row: RoleRow, width: number, focused: boolean, compact: boolean): string {
  const marker = focused ? "→" : " ";
  const enabledLabel = localize(row.enabled ? "enabled" : "disabled", row.enabled ? "已启用" : "已停用");
  const statusLabel = displayStatusLabel(row.statusLabel);
  const status = [
    row.scopeLabel,
    enabledLabel,
    statusLabel,
    ...(row.shadowed ? [localize("shadowed", "被遮蔽")] : []),
  ].filter((part, index, list) => list.indexOf(part) === index).join(" · ");
  if (compact) {
    return truncateToWidth(`${marker} ${row.name}  [${status}]`, width);
  }
  const left = `${marker} ${row.name}  [${status}]  ${row.modelLabel}`;
  const withDesc = `${left} — ${row.description}`;
  if (visibleWidth(withDesc) <= width) return withDesc;
  return truncateToWidth(left, width);
}

export interface RolePoolRenderInput {
  title?: string;
  env?: RoleEnvironment;
  rows: RoleRow[];
  state: RolePoolState;
  focusedKey?: string;
  height: number;
  width: number;
  emptyMessage?: string;
}

function rolePoolLegendLine(width: number): string {
  const full = localize("• Project  ◦ Global  ◆ Built-in · legend is not selectable", "• 项目  ◦ 全局  ◆ 内置 · 图例不可选择");
  if (visibleWidth(full) <= width) return full;
  const compact = localize("• Project ◦ Global ◆ Built-in (not selectable)", "• 项目 ◦ 全局 ◆ 内置（不可选择）");
  if (visibleWidth(compact) <= width) return compact;
  return truncateToWidth(full, width);
}

function rolePoolHelpLines(width: number, empty: boolean): string[] {
  const full = empty
    ? localize("n New role   / Search   t Change source   r Refresh   q Back", "n 新建角色   / 搜索   t 切换来源   r 刷新   q 返回")
    : localize("↑/↓ move  Enter open  n New  / Search  t Source  r Refresh  q Back", "↑/↓ 移动  Enter 打开  n 新建  / 搜索  t 来源  r 刷新  q 返回");
  if (visibleWidth(full) <= width) return [full];
  const compact = empty
    ? localize("n New · / Search · t Scope · r Refresh · q Back", "n 新建 · / 搜索 · t 范围 · r 刷新 · q 返回")
    : localize("↑↓ Enter · n New · / Search · t Scope · r Refresh · q Back", "↑↓ Enter · n 新建 · / 搜索 · t 范围 · r 刷新 · q 返回");
  if (visibleWidth(compact) <= width) return [compact];
  return wrapTextWithAnsi(compact, Math.max(8, width)).map((line) => truncateToWidth(line, width));
}

export function renderRolePoolLines(input: RolePoolRenderInput): string[] {
  const width = Math.max(12, input.width);
  const compact = width < 80;
  const lines: string[] = [];
  const queryLabel = input.state.query.trim()
    ? localize(`search "${input.state.query.trim()}"`, `搜索「${input.state.query.trim()}」`)
    : localize("no search", "未搜索");
  const scopeLabel = input.state.scopeFilter === "all" ? localize("all sources", "全部来源") : displayRoleScope(input.state.scopeFilter);
  const title = input.title ?? localize("Role Pool", "角色池");
  lines.push(truncateToWidth(`${title} (${input.rows.length}) — ${scopeLabel} · ${queryLabel}${input.env && !input.env.projectTrusted ? localize(" · project untrusted", " · 项目未受信任") : ""}`, width));
  if (!input.rows.length) {
    lines.push("");
    const message = input.emptyMessage
      ?? (input.state.query.trim()
        ? localize(`No roles match "${input.state.query.trim()}".`, `没有匹配「${input.state.query.trim()}」的角色。`)
        : localize("No roles in this source.", "此来源没有角色。"));
    for (const line of wrapTextWithAnsi(message, width)) lines.push(truncateToWidth(line, width));
    lines.push("");
    for (const helpLine of rolePoolHelpLines(width, true)) lines.push(helpLine);
    return lines;
  }

  const helpLines = rolePoolHelpLines(width, false);
  const viewport = Math.max(1, input.height - 3 - helpLines.length);
  let focusIndex = input.rows.findIndex((row) => row.key === input.state.selectedKey);
  if (focusIndex < 0) focusIndex = 0;
  let offset = input.state.scrollOffset;
  if (focusIndex < offset) offset = focusIndex;
  if (focusIndex >= offset + viewport) offset = focusIndex - viewport + 1;
  offset = Math.max(0, Math.min(Math.max(0, input.rows.length - viewport), offset));
  const end = Math.min(input.rows.length, offset + viewport);
  for (let i = offset; i < end; i++) {
    lines.push(rowText(input.rows[i], width, i === focusIndex, compact));
  }
  if (input.rows.length > viewport) {
    lines.push(truncateToWidth(localize(`  ${offset + 1}-${end} of ${input.rows.length}`, `  第 ${offset + 1}-${end} 项，共 ${input.rows.length} 项`), width));
  }
  lines.push(rolePoolLegendLine(width));
  for (const helpLine of helpLines) lines.push(helpLine);
  return lines;
}

export type RolePoolAction = (
  | { action: "open"; key: string }
  | { action: "search" }
  | { action: "refresh" }
  | { action: "scope" }
  | { action: "new" }
  | { action: "back" }
) & { selectedKey?: string; scrollOffset?: number };

export class RolePoolComponent implements Component {
  private rows: RoleRow[];
  private state: RolePoolState;
  private closed = false;

  constructor(
    private tui: TUI,
    rows: RoleRow[],
    state: RolePoolState,
    private onResult: (result: RolePoolAction | undefined) => void,
    private header: { title?: string; env?: RoleEnvironment } = {},
  ) {
    this.rows = rows;
    this.state = { ...state };
    if (!this.state.selectedKey && rows.length > 0) this.state.selectedKey = rows[0].key;
  }

  private get focusIndex(): number {
    const idx = this.rows.findIndex((row) => row.key === this.state.selectedKey);
    return idx < 0 ? 0 : idx;
  }

  private move(delta: number): void {
    if (!this.rows.length) return;
    const next = Math.max(0, Math.min(this.rows.length - 1, this.focusIndex + delta));
    this.state = { ...this.state, selectedKey: this.rows[next]?.key };
  }

  private finish(action: RolePoolAction): void {
    this.closed = true;
    this.onResult({
      ...action,
      ...(this.state.selectedKey ? { selectedKey: this.state.selectedKey } : {}),
      scrollOffset: this.state.scrollOffset,
    });
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.finish({ action: "back" });
      return;
    }
    if (matchesKey(data, "/") || matchesKey(data, "s") || matchesKey(data, "f")) {
      this.finish({ action: "search" });
      return;
    }
    if (matchesKey(data, "r")) {
      this.finish({ action: "refresh" });
      return;
    }
    if (matchesKey(data, "t")) {
      this.finish({ action: "scope" });
      return;
    }
    if (matchesKey(data, "n")) {
      this.finish({ action: "new" });
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      this.move(-1);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "down") || matchesKey(data, "j")) {
      this.move(1);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "pageUp")) {
      this.move(-10);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "pageDown")) {
      this.move(10);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, "home")) {
      if (this.rows.length) {
        this.state = { ...this.state, selectedKey: this.rows[0].key };
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, "end")) {
      if (this.rows.length) {
        this.state = { ...this.state, selectedKey: this.rows[this.rows.length - 1].key };
        this.tui.requestRender();
      }
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      const row = this.rows[this.focusIndex];
      if (!row) return;
      this.finish({ action: "open", key: row.key });
    }
  }

  render(width: number): string[] {
    const height = Math.max(8, this.tui?.terminal?.rows ?? 24);
    const viewport = Math.max(1, height - 4);
    const idx = this.rows.findIndex((row) => row.key === this.state.selectedKey);
    const focusIndex = idx < 0 ? 0 : idx;
    let offset = this.state.scrollOffset;
    if (focusIndex < offset) offset = focusIndex;
    if (focusIndex >= offset + viewport) offset = focusIndex - viewport + 1;
    offset = Math.max(0, Math.min(Math.max(0, this.rows.length - viewport), offset));
    this.state = { ...this.state, scrollOffset: offset };
    const lines = renderRolePoolLines({
      title: this.header.title,
      env: this.header.env,
      rows: this.rows,
      state: this.state,
      height,
      width: Math.max(12, width - 2),
    });
    const rendered = lines.map((line) => ` ${truncateToWidth(line, Math.max(10, width - 2))}`);
    while (rendered.length < height) rendered.push(" ");
    return rendered;
  }

  invalidate(): void {}
}

export async function showRolePoolComponent(
  ctx: ExtensionCommandContext,
  input: {
    rows: RoleRow[];
    state: RolePoolState;
    snapshot: RolePoolSnapshot;
    title?: string;
  },
): Promise<RolePoolAction | undefined> {
  if (!isExplicitNonTui(ctx) && typeof ctx.ui.custom === "function") {
    const custom = await ctx.ui.custom<RolePoolAction | undefined>(
      (tui, _theme, _kb, done) =>
        new RolePoolComponent(
          tui as TUI,
          input.rows,
          input.state,
          done,
          { title: input.title, env: input.snapshot.env },
        ),
      { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } },
    );
    if (custom !== undefined) return custom;
  }
  // Minimal-context fallback (plain mock contexts and RPC mode where custom()
  // resolves undefined without rendering). It remains a single standard select
  // for both non-empty and empty lists and never depends on custom().
  const actionMap = new Map<string, RolePoolAction>();
  const options: string[] = [];
  const addAction = (label: string, action: RolePoolAction) => {
    let unique = label;
    let suffix = 2;
    while (actionMap.has(unique)) unique = `${label} (${suffix++})`;
    actionMap.set(unique, action);
    options.push(unique);
  };
  for (const row of input.rows) {
    addAction(
      localize(
        `${row.name} [${row.scopeLabel} · ${displayStatusLabel(row.statusLabel)}] — ${row.description}`,
        `${row.name} [${row.scopeLabel} · ${displayStatusLabel(row.statusLabel)}] — ${row.description}`,
      ),
      { action: "open", key: row.key },
    );
  }
  addAction(localize("New role", "新建角色"), { action: "new" });
  addAction(localize("Search", "搜索"), { action: "search" });
  addAction(localize("Change source", "切换来源"), { action: "scope" });
  addAction(localize("Refresh", "刷新"), { action: "refresh" });
  addAction(localize("Back", "返回"), { action: "back" });
  const title = input.rows.length
    ? `${input.title ?? localize("Role Pool", "角色池")} (${input.rows.length})`
    : (input.title ?? localize("Role Pool", "角色池"));
  const choice = await ctx.ui.select(title, options);
  if (!choice) return { action: "back" };
  return actionMap.get(choice) ?? { action: "back" };
}

export function cycleScopeFilter(current: RoleScopeFilter): RoleScopeFilter {
  return current === "all" ? "project" : current === "project" ? "global" : current === "global" ? "builtin" : "all";
}

/** Locate a target from a stable key, never by display label. */
export function findTargetByKey(snapshot: RolePoolSnapshot, key: string): RoleTarget | undefined {
  return snapshot.targets.find((target) => target.key === key || roleTargetKey(target.scope, target.path ?? target.roleName) === key);
}

/** Fill a missing selectedKey with the first row after filtering. */
export function ensureRolePoolSelection(rows: RoleRow[], state: RolePoolState): RolePoolState {
  if (rows.length === 0) return { ...state, selectedKey: undefined, scrollOffset: 0 };
  if (state.selectedKey && rows.some((row) => row.key === state.selectedKey)) return state;
  return { ...state, selectedKey: rows[0].key, scrollOffset: 0 };
}
