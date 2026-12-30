/**
 * Focusable, scroll-stable multi-select and option-list components.
 *
 * The pure state helpers are UI independent so focus/scroll/selection
 * semantics can be tested without a terminal; the `Component` wrapper reuses
 * tui-shim width/key utilities and returns only an intent through `done()`.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../i18n.js";
import { isExplicitNonTui, notifyNativeTuiOnly } from "./host-capability.js";
import type { DraftPermission, DraftTools } from "../forge/pool/role-draft.js";
import { BUILTIN_TOOL_NAMES } from "../agent-types.js";
import {
  type Component,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./tui-shim.js";

export interface ChecklistItem {
  key: string;
  label: string;
  detail?: string;
  checked?: boolean;
  radioGroup?: string;
  disabled?: boolean;
  disabledReason?: string;
}

export interface ChecklistState {
  items: ChecklistItem[];
  selected: string[];
  focusKey?: string;
  focusIndex: number;
  scrollOffset: number;
}

function selectedSet(state: ChecklistState): Set<string> {
  return new Set(state.selected);
}

export function createChecklistState(
  items: ChecklistItem[],
  options: { selected?: Iterable<string>; focusKey?: string } = {},
): ChecklistState {
  const selected = options.selected
    ? [...options.selected]
    : items.filter((item) => item.checked).map((item) => item.key);
  let focusIndex = Math.max(0, items.findIndex((item) => item.key === options.focusKey));
  if (focusIndex < 0) focusIndex = 0;
  return { items, selected, focusKey: items[focusIndex]?.key, focusIndex, scrollOffset: 0 };
}

export function moveChecklistFocus(state: ChecklistState, delta: number): ChecklistState {
  if (state.items.length === 0) return state;
  const nextIndex = Math.max(0, Math.min(state.items.length - 1, state.focusIndex + delta));
  return {
    ...state,
    focusIndex: nextIndex,
    focusKey: state.items[nextIndex]?.key,
  };
}

export function setChecklistFocus(state: ChecklistState, key: string): ChecklistState {
  const idx = state.items.findIndex((item) => item.key === key);
  if (idx < 0) return state;
  return { ...state, focusIndex: idx, focusKey: key };
}

/** Toggle checkbox or select radio item. Disabled rows never change selection. */
export function toggleChecklistItem(state: ChecklistState, key = state.focusKey): ChecklistState {
  const idx = state.items.findIndex((item) => item.key === key);
  if (idx < 0) return state;
  const item = state.items[idx];
  if (item.disabled) return state;
  const selected = selectedSet(state);
  if (item.radioGroup) {
    const inGroup = state.items.filter((entry) => entry.radioGroup === item.radioGroup);
    for (const entry of inGroup) selected.delete(entry.key);
    selected.add(item.key);
  } else if (selected.has(item.key)) {
    selected.delete(item.key);
  } else {
    selected.add(item.key);
  }
  return {
    ...state,
    selected: [...selected],
    focusKey: item.key,
    focusIndex: idx,
  };
}

export function ensureChecklistVisible(
  state: ChecklistState,
  viewportRows: number,
): ChecklistState {
  const rows = Math.max(1, viewportRows);
  let offset = state.scrollOffset;
  if (state.focusIndex < offset) offset = state.focusIndex;
  if (state.focusIndex >= offset + rows) offset = state.focusIndex - rows + 1;
  const maxOffset = Math.max(0, state.items.length - rows);
  offset = Math.max(0, Math.min(maxOffset, offset));
  return offset === state.scrollOffset ? state : { ...state, scrollOffset: offset };
}

export interface ChecklistRenderOptions {
  title: string;
  help?: string;
  status?: string;
  height: number;
  width: number;
}

export function renderChecklistLines(
  state: ChecklistState,
  options: ChecklistRenderOptions,
): string[] {
  const width = Math.max(10, options.width);
  const lines: string[] = [];
  lines.push(truncateToWidth(options.title, width));
  if (!state.items.length) {
    lines.push(truncateToWidth(`  ${t("(no options)", "（无选项）")}`, width));
  } else {
    const viewport = Math.max(1, options.height - 4);
    const fitted = ensureChecklistVisible(state, viewport);
    const end = Math.min(fitted.items.length, fitted.scrollOffset + viewport);
    for (let i = fitted.scrollOffset; i < end; i++) {
      const item = fitted.items[i];
      const focused = i === fitted.focusIndex;
      const marker = focused ? ">" : " ";
      const selected = fitted.selected.includes(item.key);
      const box = item.disabled ? "-" : selected ? "x" : " ";
      const reason = item.disabled && item.disabledReason ? ` [${item.disabledReason}]` : "";
      const detail = item.detail ? ` — ${item.detail}` : "";
      const text = `${marker} [${box}] ${item.label}${detail}${reason}`;
      lines.push(truncateToWidth(text, width));
    }
    if (fitted.items.length > viewport) {
      lines.push(truncateToWidth(
        `  ${fitted.scrollOffset + 1}-${end} ${t("of", "/")} ${fitted.items.length} (PgUp/PgDn)`,
        width,
      ));
    }
  }
  if (options.status) {
    for (const line of wrapTextWithAnsi(options.status, width)) {
      lines.push(truncateToWidth(line, width));
    }
  }
  const help = options.help ?? t("↑/↓ move  Space toggle  Enter confirm  Esc back", "↑/↓ 移动  空格 选择  Enter 确认  Esc 返回");
  for (const line of wrapTextWithAnsi(help, width)) lines.push(truncateToWidth(line, width));
  return lines;
}

function pickerHelpLines(full: string, compact: string, width: number): string[] {
  const chosen = visibleWidth(full) <= width ? full : compact;
  return wrapTextWithAnsi(chosen, Math.max(8, width)).map((line) => truncateToWidth(line, width));
}

export class ChecklistComponent implements Component {
  private state: ChecklistState;
  private closed = false;
  constructor(
    private tui: TUI,
    initial: ChecklistState,
    private title: string,
    private help: string | undefined,
    private onResult: (result: { selected: string[]; focusKey?: string; scrollOffset: number } | undefined) => void,
    private status?: string,
  ) {
    this.state = initial;
  }

  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, "escape")) {
      this.closed = true;
      this.onResult(undefined);
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "return")) {
      this.closed = true;
      this.onResult({
        selected: [...this.state.selected],
        focusKey: this.state.focusKey,
        scrollOffset: this.state.scrollOffset,
      });
      return;
    }
    let changed = false;
    if (matchesKey(data, "up") || matchesKey(data, "k")) {
      this.state = moveChecklistFocus(this.state, -1);
      changed = true;
    } else if (matchesKey(data, "down") || matchesKey(data, "j")) {
      this.state = moveChecklistFocus(this.state, 1);
      changed = true;
    } else if (matchesKey(data, "pageUp")) {
      this.state = moveChecklistFocus(this.state, -10);
      changed = true;
    } else if (matchesKey(data, "pageDown")) {
      this.state = moveChecklistFocus(this.state, 10);
      changed = true;
    } else if (matchesKey(data, "home")) {
      this.state = moveChecklistFocus(this.state, -this.state.items.length);
      changed = true;
    } else if (matchesKey(data, "end")) {
      this.state = moveChecklistFocus(this.state, this.state.items.length);
      changed = true;
    } else if (matchesKey(data, "space") || matchesKey(data, "x")) {
      this.state = toggleChecklistItem(this.state);
      changed = true;
    }
    if (changed) this.tui.requestRender();
  }

  render(width: number): string[] {
    const height = Math.max(8, this.tui?.terminal?.rows ?? 24);
    this.state = ensureChecklistVisible(this.state, Math.max(1, height - 4));
    const lines = renderChecklistLines(this.state, {
      title: this.title,
      help: this.help,
      status: this.status,
      height,
      width: Math.max(10, width - 2),
    });
    return lines.map((line) => ` ${line}`);
  }

  invalidate(): void {}
}

export async function runChecklist(
  ctx: ExtensionCommandContext,
  input: {
    title: string;
    help?: string;
    status?: string;
    items: ChecklistItem[];
    initial?: ChecklistState;
  },
): Promise<{ selected: string[]; focusKey?: string; scrollOffset: number } | undefined> {
  const state = input.initial ?? createChecklistState(input.items);
  if (isExplicitNonTui(ctx)) {
    notifyNativeTuiOnly(ctx, t("role multi-select", "角色多选"));
    return undefined;
  }
  if (typeof ctx.ui.custom !== "function") {
    // Fallback for minimal test contexts: one item per select round while
    // preserving selection is not possible; expose the list as plain choices.
    const optionMap = new Map<string, string>();
    const options = input.items.map((item) => {
      const label = `${item.checked ? "[x]" : "[ ]"} ${item.key} — ${item.label}`;
      optionMap.set(label, item.key);
      return label;
    });
    const selected = await ctx.ui.select(input.title, options);
    if (!selected) return undefined;
    const key = optionMap.get(selected);
    return { selected: key ? [key] : [], scrollOffset: 0 };
  }
  return await ctx.ui.custom<{ selected: string[]; focusKey?: string; scrollOffset: number } | undefined>(
    (tui, _theme, _kb, done) =>
      new ChecklistComponent(
        tui as TUI,
        state,
        input.title,
        input.help,
        done,
        input.status,
      ),
  );
}

export interface ToolsPickerState {
  mode: "default" | "none" | "selected" | "wildcard" | "invalid";
  names: string[];
  focusIndex: number;
  scrollOffset: number;
  invalidValue?: string;
}

// A wildcard covers built-ins only. Keep explicitly named extension tools
// when entering or leaving wildcard mode, without granting other extensions.
function extensionNames(names: readonly string[]): string[] {
  return [...new Set(names.filter(name => name !== '*' && !BUILTIN_TOOL_NAMES.includes(name)))];
}

export function createToolsPickerState(tools: DraftTools, invalidValue?: string): ToolsPickerState {
  const unique = [...new Set(tools.names.map((n) => n.trim()).filter(Boolean))];
  let mode = tools.mode as ToolsPickerState["mode"];
  if (unique.includes("*")) mode = "wildcard";
  if (unique.includes("all") && mode === "selected") {
    mode = "invalid";
  }
  if (unique.includes("none") && mode === "selected" && unique.length === 1) mode = "none";
  const names = mode === "selected" ? unique : mode === "wildcard" ? ["*", ...extensionNames(unique)] : [];
  return {
    mode,
    names,
    focusIndex: 0,
    scrollOffset: 0,
    ...(invalidValue ? { invalidValue } : unique.includes("all") ? { invalidValue: "all" } : {}),
  };
}

export function toDraftTools(state: ToolsPickerState): DraftTools {
  if (state.mode === "default") return { mode: "default", names: [] };
  if (state.mode === "none") return { mode: "none", names: [] };
  if (state.mode === "wildcard") return { mode: "selected", names: ["*", ...extensionNames(state.names)] };
  if (state.mode === "invalid") return { mode: "selected", names: [state.invalidValue ?? "all"] };
  const names = [...new Set(state.names.filter(Boolean))].sort();
  return names.length ? { mode: "selected", names } : { mode: "none", names: [] };
}

export interface ToolsPickerRow {
  key: string;
  kind: "mode" | "tool" | "info";
  label: string;
  selectable: boolean;
  checked: boolean;
  detail?: string;
}

export function toolsPickerRows(state: ToolsPickerState): ToolsPickerRow[] {
  const rows: ToolsPickerRow[] = [
    { key: "mode:default", kind: "mode", label: t("Default — all built-in tools (omit tools key)", "默认 — 所有内置工具（省略 tools 键）"), selectable: true, checked: state.mode === "default" },
    { key: "mode:none", kind: "mode", label: t("None — no built-in tools (tools: none)", "无 — 不使用内置工具（tools: none）"), selectable: true, checked: state.mode === "none" },
    { key: "mode:wildcard", kind: "mode", label: t("Wildcard — all built-in tools (tools: '*')", "通配 — 所有内置工具（tools: '*'）"), selectable: true, checked: state.mode === "wildcard" },
  ];
  if (state.mode === "invalid") {
    rows.push({
      key: "mode:invalid",
      kind: "info",
      label: t(`Invalid legacy declaration: tools: ${state.invalidValue ?? "all"}`, `无效的旧声明：tools: ${state.invalidValue ?? "all"}`),
      selectable: false,
      checked: false,
      detail: t("choose Default, None, Wildcard or an explicit tool list to repair", "选择默认、无、通配或明确的工具列表来修复"),
    });
  }
  for (const tool of BUILTIN_TOOL_NAMES) {
    rows.push({
      key: `tool:${tool}`,
      kind: "tool",
      label: tool,
      selectable: true,
      checked: state.mode === "selected" && state.names.includes(tool),
      ...(state.mode === "default" ? { detail: t("inherited from default", "继承默认") } : {}),
    });
  }
  return rows;
}

export function selectableToolRowIndexes(rows: ToolsPickerRow[]): number[] {
  const out: number[] = [];
  rows.forEach((row, index) => { if (row.selectable) out.push(index); });
  return out;
}

export function moveToolPickerFocus(state: ToolsPickerState, delta: number): ToolsPickerState {
  const rows = toolsPickerRows(state);
  const selectable = selectableToolRowIndexes(rows);
  if (!selectable.length) return state;
  let pos = selectable.indexOf(state.focusIndex);
  if (pos < 0) pos = delta >= 0 ? 0 : selectable.length - 1;
  else pos = Math.max(0, Math.min(selectable.length - 1, pos + delta));
  return { ...state, focusIndex: selectable[pos] };
}

export function toggleToolPickerRow(state: ToolsPickerState, rowIndex = state.focusIndex): ToolsPickerState {
  const rows = toolsPickerRows(state);
  const row = rows[rowIndex];
  if (!row || !row.selectable) return state;
  if (row.key === "mode:default") return { ...state, mode: "default", names: [] };
  if (row.key === "mode:none") return { ...state, mode: "none", names: [] };
  if (row.key === "mode:wildcard") return { ...state, mode: "wildcard", names: ["*", ...extensionNames(state.names)] };
  if (row.key.startsWith("tool:")) {
    const tool = row.key.slice("tool:".length);
    let names = state.mode === "selected" ? [...state.names] : state.mode === "wildcard" ? extensionNames(state.names) : [];
    if (names.includes(tool)) names = names.filter((n) => n !== tool);
    else names.push(tool);
    names = [...new Set(names)].sort();
    if (names.length === 0) return { ...state, mode: "none", names: [] };
    return { ...state, mode: "selected", names };
  }
  return state;
}

export async function runToolsPicker(
  ctx: ExtensionCommandContext,
  initial: DraftTools,
  options: { title?: string; status?: string } = {},
): Promise<DraftTools | undefined> {
  let state = createToolsPickerState(initial);
  if (isExplicitNonTui(ctx)) {
    notifyNativeTuiOnly(ctx, t("tools multi-select", "工具多选"));
    return undefined;
  }
  if (typeof ctx.ui.custom !== "function") {
    const defaultLabel = t("Default (all built-in tools)", "默认（所有内置工具）");
    const noneLabel = t("None", "无");
    const cancelLabel = t("Cancel", "取消");
    const actionMap = new Map<string, { mode: "default" } | { mode: "none" } | { mode: "selected"; name: string }>();
    actionMap.set(defaultLabel, { mode: "default" });
    actionMap.set(noneLabel, { mode: "none" });
    for (const tool of BUILTIN_TOOL_NAMES) actionMap.set(tool, { mode: "selected", name: tool });
    actionMap.set(cancelLabel, { mode: "none" });
    const choice = await ctx.ui.select(options.title ?? t("Tools", "工具"), [...actionMap.keys()]);
    if (!choice || choice === cancelLabel) return undefined;
    const chosen = actionMap.get(choice);
    if (!chosen) return undefined;
    if (chosen.mode === "default") return { mode: "default", names: [] };
    if (chosen.mode === "none") return { mode: "none", names: [] };
    return { mode: "selected", names: [chosen.name] };
  }
  for (;;) {
    const result = await ctx.ui.custom<{ submitted: boolean; state: ToolsPickerState }>(
      (tui, _theme, _kb, done) => {
        const component: Component & { handleInput(data: string): void } = {
          handleInput: (data: string) => {
            if (matchesKey(data, "escape")) {
              done({ submitted: false, state });
              return;
            }
            if (matchesKey(data, "enter") || matchesKey(data, "return")) {
              done({ submitted: true, state });
              return;
            }
            let next = state;
            if (matchesKey(data, "up") || matchesKey(data, "k")) next = moveToolPickerFocus(state, -1);
            else if (matchesKey(data, "down") || matchesKey(data, "j")) next = moveToolPickerFocus(state, 1);
            else if (matchesKey(data, "space") || matchesKey(data, "x")) next = toggleToolPickerRow(state);
            else if (matchesKey(data, "pageUp")) next = moveToolPickerFocus(state, -8);
            else if (matchesKey(data, "pageDown")) next = moveToolPickerFocus(state, 8);
            if (next !== state || matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "j") || matchesKey(data, "k")) {
              state = next;
              tui.requestRender();
            }
          },
          render: (width: number) => {
            const innerWidth = Math.max(10, width - 2);
            const rows = toolsPickerRows(state);
            const modeLabel = t(`Mode: ${state.mode}${state.mode === "selected" ? ` (${state.names.join(", ") || "none"})` : ""}`, `模式：${state.mode}${state.mode === "selected" ? `（${state.names.join(", ") || "无"}）` : ""}`);
            const modeLines = wrapTextWithAnsi(options.status ?? modeLabel, innerWidth)
              .map((line) => truncateToWidth(line, innerWidth));
            const helpLines = pickerHelpLines(
              t("↑/↓ move  Space toggle  Enter confirm  Esc cancel (draft unchanged)", "↑/↓ 移动  空格 选择  Enter 确认  Esc 取消（草稿不变）"),
              t("↑↓ Space toggle Enter confirm Esc cancel (draft unchanged)", "↑↓ 空格选择 Enter 确认 Esc 取消（草稿不变）"),
              innerWidth,
            );
            const terminalRows = (tui as TUI).terminal.rows;
            const statusBudget = Math.max(0, terminalRows - 3 - helpLines.length);
            if (modeLines.length > statusBudget) {
              modeLines.splice(statusBudget);
              if (modeLines.length) modeLines[modeLines.length - 1] = truncateToWidth(modeLines.at(-1)!, innerWidth - 1) + "…";
            }
            const available = Math.max(1, terminalRows - 3 - modeLines.length - helpLines.length);
            const maxOffset = Math.max(0, rows.length - available);
            if (state.focusIndex < state.scrollOffset) state.scrollOffset = state.focusIndex;
            if (state.focusIndex >= state.scrollOffset + available) {
              state.scrollOffset = state.focusIndex - available + 1;
            }
            state.scrollOffset = Math.max(0, Math.min(maxOffset, state.scrollOffset));
            const end = Math.min(rows.length, state.scrollOffset + available);
            const lines = [truncateToWidth(options.title ?? t("Tools — permissions", "工具 — 权限"), innerWidth)];
            for (let i = state.scrollOffset; i < end; i++) {
              const row = rows[i];
              const marker = i === state.focusIndex ? ">" : " ";
              const box = !row.selectable ? "-" : row.checked ? "x" : " ";
              const detail = row.detail ? ` — ${row.detail}` : "";
              lines.push(truncateToWidth(`${marker} [${box}] ${row.label}${detail}`, innerWidth));
            }
            if (rows.length > available) {
              lines.push(truncateToWidth(`  ${state.scrollOffset + 1}-${end} ${t("of", "/")} ${rows.length}`, innerWidth));
            }
            lines.push(...modeLines, ...helpLines);
            const rendered = lines.map((line) => ` ${truncateToWidth(line, innerWidth)}`);
            while (rendered.length < terminalRows) rendered.push(" ");
            return rendered;
          },
          invalidate: () => {},
        };
        return component;
      },
    );
    if (!result?.submitted) return undefined;
    state = result.state;
    const next = toDraftTools(state);
    if (next.mode === "selected" && next.names.includes("all")) {
      ctx.ui.notify(t("tools: all is invalid; choose Default, None, Wildcard or a concrete tool list.", "tools: all 无效；请选择默认、无、通配或明确的工具列表。"), "warning");
      continue;
    }
    return next;
  }
}

export interface PermissionPickerRow {
  key: string;
  kind: "mode" | "entry" | "action" | "info";
  label: string;
  selectable: boolean;
  checked: boolean;
  detail?: string;
}

export interface PermissionPickerState {
  permission: DraftPermission;
  focusIndex: number;
  scrollOffset: number;
}

export function createPermissionPickerState(permission: DraftPermission): PermissionPickerState {
  const names = [...new Set(permission.names.map((n) => n.trim()).filter(Boolean))].sort();
  let mode = permission.mode;
  if (mode === "selected" && names.length === 0) mode = "disabled";
  return {
    permission: { mode, names: mode === "selected" ? names : [] },
    focusIndex: 0,
    scrollOffset: 0,
  };
}

export function permissionPickerRows(
  state: PermissionPickerState,
  options: { field: "skills" | "extensions"; discovered: string[]; notFound?: string[]; unavailableNote?: string },
): PermissionPickerRow[] {
  const p = state.permission;
  const rows: PermissionPickerRow[] = [
    { key: "mode:inherit", kind: "mode", label: t("Inherit (no explicit field; inherit all)", "继承（不写显式字段；继承全部）"), selectable: true, checked: p.mode === "inherit" },
    { key: "mode:disabled", kind: "mode", label: t("Disabled (write false)", "禁用（写入 false）"), selectable: true, checked: p.mode === "disabled" },
  ];
  if (options.unavailableNote) {
    rows.push({ key: "info:unavailable", kind: "info", label: options.unavailableNote, selectable: false, checked: false });
  }
  const entries = new Map<string, { discovered: boolean }>();
  for (const name of options.discovered) entries.set(name, { discovered: true });
  for (const name of options.notFound ?? []) {
    if (!entries.has(name)) entries.set(name, { discovered: false });
  }
  if (p.mode === "selected") {
    for (const name of p.names) {
      if (!entries.has(name)) entries.set(name, { discovered: false });
    }
  }
  const sorted = [...entries.keys()].sort((a, b) => a.localeCompare(b));
  if (options.field === "extensions" && sorted.length === 0) {
    rows.push({ key: "info:none", kind: "info", label: t("No extensions discovered; add a name or use inherit/disabled.", "未发现扩展；可添加名称或使用继承/禁用。"), selectable: false, checked: false });
  }
  for (const name of sorted) {
    const info = entries.get(name)!;
    rows.push({
      key: `entry:${name}`,
      kind: "entry",
      label: name,
      selectable: true,
      checked: p.mode === "selected" && p.names.includes(name),
      ...(info.discovered ? {} : { detail: t("not discovered in the verified directories", "在已核实目录中未发现") }),
    });
  }
  if (options.field === "skills") {
    rows.push({ key: "action:add", kind: "action", label: t("Add skill name…", "添加技能名称…"), selectable: true, checked: false });
  } else {
    rows.push({ key: "action:add", kind: "action", label: t("Add extension name…", "添加扩展名称…"), selectable: true, checked: false });
  }
  return rows;
}

export function movePermissionFocus(
  state: PermissionPickerState,
  rows: PermissionPickerRow[],
  delta: number,
): PermissionPickerState {
  const selectable = rows.map((r, i) => (r.selectable ? i : -1)).filter((i) => i >= 0);
  if (!selectable.length) return state;
  let pos = selectable.indexOf(state.focusIndex);
  if (pos < 0) pos = delta >= 0 ? 0 : selectable.length - 1;
  else pos = Math.max(0, Math.min(selectable.length - 1, pos + delta));
  return { ...state, focusIndex: selectable[pos] };
}

export function togglePermissionRow(
  state: PermissionPickerState,
  row: PermissionPickerRow,
): { state: PermissionPickerState; addRequested?: boolean } {
  if (!row.selectable) return { state };
  if (row.key === "mode:inherit") return { state: { ...state, permission: { mode: "inherit", names: [] } } };
  if (row.key === "mode:disabled") return { state: { ...state, permission: { mode: "disabled", names: [] } } };
  if (row.key === "action:add") return { state, addRequested: true };
  if (row.key.startsWith("entry:")) {
    const name = row.key.slice("entry:".length);
    let names = state.permission.mode === "selected" ? [...state.permission.names] : [];
    if (state.permission.mode === "selected" && names.includes(name)) {
      names = names.filter((n) => n !== name);
    } else {
      names = [...new Set([...names, name])];
    }
    names.sort((a, b) => a.localeCompare(b));
    if (names.length === 0) {
      return { state: { ...state, permission: { mode: "disabled", names: [] } } };
    }
    return { state: { ...state, permission: { mode: "selected", names } } };
  }
  return { state };
}

export async function runPermissionPicker(
  ctx: ExtensionCommandContext,
  input: {
    field: "skills" | "extensions";
    initial: DraftPermission;
    discovered: string[];
    notFound?: string[];
    unavailableNote?: string;
    title?: string;
  },
): Promise<DraftPermission | undefined> {
  let state = createPermissionPickerState(input.initial);
  const title = input.title ?? (input.field === "skills" ? t("Skills — permissions", "技能 — 权限") : t("Extensions — permissions", "扩展 — 权限"));
  if (isExplicitNonTui(ctx)) {
    notifyNativeTuiOnly(ctx, input.field === "skills" ? t("Skills multi-select", "Skills 多选") : t("Extensions multi-select", "Extensions 多选"));
    return undefined;
  }
  if (typeof ctx.ui.custom !== "function") {
    const inheritLabel = t("Inherit (default)", "继承（默认）");
    const disabledLabel = t("Disabled (false)", "禁用（false）");
    const cancelLabel = t("Cancel", "取消");
    const actionMap = new Map<string, { mode: "inherit" } | { mode: "disabled" } | { mode: "selected"; name: string }>();
    actionMap.set(inheritLabel, { mode: "inherit" });
    actionMap.set(disabledLabel, { mode: "disabled" });
    for (const name of input.discovered) actionMap.set(`${t("Selected", "已选")}: ${name}`, { mode: "selected", name });
    actionMap.set(cancelLabel, { mode: "disabled" });
    const choice = await ctx.ui.select(title, [...actionMap.keys()]);
    if (!choice || choice === cancelLabel) return undefined;
    const chosen = actionMap.get(choice);
    if (!chosen) return undefined;
    if (chosen.mode === "inherit") return { mode: "inherit", names: [] };
    if (chosen.mode === "disabled") return { mode: "disabled", names: [] };
    return { mode: "selected", names: [chosen.name] };
  }
  for (;;) {
    const result = await ctx.ui.custom<{ submitted: boolean; state: PermissionPickerState; addRequested?: boolean }>(
      (tui, _theme, _kb, done) => {
        const component: Component = {
          handleInput: (data: string) => {
            const rows = permissionPickerRows(state, input);
            if (matchesKey(data, "escape")) {
              done({ submitted: false, state });
              return;
            }
            if (matchesKey(data, "enter") || matchesKey(data, "return")) {
              const row = rows[state.focusIndex];
              if (row?.key === "action:add") {
                done({ submitted: false, state, addRequested: true });
                return;
              }
              done({ submitted: true, state });
              return;
            }
            let next = state;
            if (matchesKey(data, "up") || matchesKey(data, "k")) next = movePermissionFocus(state, rows, -1);
            else if (matchesKey(data, "down") || matchesKey(data, "j")) next = movePermissionFocus(state, rows, 1);
            else if (matchesKey(data, "space") || matchesKey(data, "x")) {
              const row = rows[state.focusIndex];
              if (row) {
                const toggled = togglePermissionRow(state, row);
                if (toggled.addRequested) {
                  done({ submitted: false, state, addRequested: true });
                  return;
                }
                next = toggled.state;
              }
            }
            if (next !== state) {
              state = next;
              tui.requestRender();
            }
          },
          render: (width: number) => {
            const innerWidth = Math.max(10, width - 2);
            const rows = permissionPickerRows(state, input);
            const modeLabel = state.permission.mode === "selected"
              ? t(`Selected: ${state.permission.names.join(", ") || "none"}`, `已选：${state.permission.names.join(", ") || "无"}`)
              : state.permission.mode === "disabled"
                ? t("Disabled (false)", "禁用（false）")
                : t("Inherit (no explicit field)", "继承（无显式字段）");
            const modeLines = wrapTextWithAnsi(modeLabel, innerWidth)
              .map((line) => truncateToWidth(line, innerWidth));
            const helpLines = pickerHelpLines(
              t("↑/↓ move  Space toggle  Enter confirm/add  Esc cancel", "↑/↓ 移动  空格 选择  Enter 确认/添加  Esc 取消"),
              t("↑↓ · Space toggle · Enter confirm/add · Esc cancel", "↑↓ · 空格选择 · Enter 确认/添加 · Esc 取消"),
              innerWidth,
            );
            const terminalRows = (tui as TUI).terminal.rows;
            const statusBudget = Math.max(0, terminalRows - 3 - helpLines.length);
            if (modeLines.length > statusBudget) {
              modeLines.splice(statusBudget);
              if (modeLines.length) modeLines[modeLines.length - 1] = truncateToWidth(modeLines.at(-1)!, innerWidth - 1) + "…";
            }
            const available = Math.max(1, terminalRows - 3 - modeLines.length - helpLines.length);
            const maxOffset = Math.max(0, rows.length - available);
            if (state.focusIndex < state.scrollOffset) state.scrollOffset = state.focusIndex;
            if (state.focusIndex >= state.scrollOffset + available) {
              state.scrollOffset = state.focusIndex - available + 1;
            }
            state.scrollOffset = Math.max(0, Math.min(maxOffset, state.scrollOffset));
            const end = Math.min(rows.length, state.scrollOffset + available);
            const lines = [truncateToWidth(title, innerWidth)];
            for (let i = state.scrollOffset; i < end; i++) {
              const row = rows[i];
              const marker = i === state.focusIndex ? ">" : " ";
              const box = row.selectable ? (row.checked ? "x" : " ") : "-";
              const detail = row.detail ? ` — ${row.detail}` : "";
              lines.push(truncateToWidth(`${marker} [${box}] ${row.label}${detail}`, innerWidth));
            }
            if (rows.length > available) {
              lines.push(truncateToWidth(`  ${state.scrollOffset + 1}-${end} ${t("of", "/")} ${rows.length}`, innerWidth));
            }
            lines.push(...modeLines, ...helpLines);
            const rendered = lines.map((line) => ` ${truncateToWidth(line, innerWidth)}`);
            while (rendered.length < terminalRows) rendered.push(" ");
            return rendered;
          },
          invalidate: () => {},
        };
        return component;
      },
    );
    if (!result) return undefined;
    state = result.state;
    if (result.addRequested) {
      const currentNames = state.permission.mode === "selected"
        ? state.permission.names
        : [];
      const raw = await ctx.ui.input(input.field === "skills" ? t("Add skill name (comma-separated)", "添加技能名称（逗号分隔）") : t("Add extension name (comma-separated)", "添加扩展名称（逗号分隔）"), "");
      if (raw === undefined) continue;
      const added = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (added.length === 0) continue;
      const merged = [...new Set([...currentNames, ...added])].sort((a, b) => a.localeCompare(b));
      state = { ...state, permission: { mode: "selected", names: merged } };
      continue;
    }
    if (!result.submitted) return undefined;
    return state.permission;
  }
}

/** Small helper for custom content overlays to wrap+truncate every line. */
export function clampLines(lines: string[], width: number): string[] {
  const safeWidth = Math.max(1, width);
  const out: string[] = [];
  for (const line of lines) {
    if (visibleWidth(line) <= safeWidth) out.push(line);
    else out.push(...wrapTextWithAnsi(line, safeWidth));
  }
  return out.map((line) => truncateToWidth(line, safeWidth));
}
