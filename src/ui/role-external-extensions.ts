/**
 * External extensions panel: saved selection vs. effective scope.
 *
 * The panel offers three explicit modes (inherit allowed, none, specify
 * trusted), shows the effective value and restriction reasons, and returns
 * undefined on Esc/cancel so callers never mutate the draft. Native TUI uses
 * a custom single-panel component; RPC/minimal hosts use standard select and
 * input dialogs without invoking custom(), preserving explicit confirmation.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../i18n.js";
import type { DraftPermission } from "../forge/pool/role-draft.js";
import {
  externalExtensionsEffectiveLine,
  externalExtensionsEffectiveLabel,
  externalExtensionsSavedLabel,
  type RoleExternalExtensionView,
} from "../forge/pool/role-effective.js";
import { isExplicitNonTui } from "./host-capability.js";
import {
  type Component,
  matchesKey,
  type TUI,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./tui-shim.js";

export interface ExternalExtensionsPickerInput {
  initial: DraftPermission;
  title?: string;
  /** Evaluate the effective view for a candidate selection in the current role context. */
  evaluate: (permission: DraftPermission) => RoleExternalExtensionView;
}

export interface ExternalExtensionsPickerState {
  permission: DraftPermission;
  focusIndex: number;
  scrollOffset: number;
}

export interface ExternalExtensionsPickerRow {
  key: string;
  kind: "mode" | "entry" | "action" | "info";
  label: string;
  selectable: boolean;
  checked: boolean;
  detail?: string;
}

function normalizeNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => name.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

export function createExternalExtensionsPickerState(
  initial: DraftPermission,
): ExternalExtensionsPickerState {
  const names = normalizeNames(initial.names);
  let mode = initial.mode;
  if (mode === "selected" && names.length === 0) mode = "disabled";
  return {
    permission: { mode, names: mode === "selected" ? names : [] },
    focusIndex: 0,
    scrollOffset: 0,
  };
}

function modeLabel(mode: DraftPermission["mode"]): string {
  if (mode === "inherit") {
    return t("Inherit allowed external extensions", "继承已允许的外部扩展");
  }
  if (mode === "disabled") {
    return t("None (disable external extensions)", "无（禁用外部扩展）");
  }
  return t("Specify trusted extensions", "指定已信任的扩展");
}

export function externalExtensionsPanelTitle(): string {
  return t("Permissions · External Extensions", "权限 · 外部扩展");
}

export function externalExtensionsStatusLines(view: RoleExternalExtensionView): string[] {
  const lines = [
    t(
      `Selected mode (after save): ${externalExtensionsSavedLabel(view)}`,
      `所选模式（保存后）：${externalExtensionsSavedLabel(view)}`,
    ),
    externalExtensionsEffectiveLine(view),
  ];
  for (const reason of view.restrictionReasons) {
    lines.push(t(`Restriction: ${reason}`, `限制：${reason}`));
  }
  for (const blocked of view.blocked) {
    if (view.savedMode === "selected" && !view.effective.includes(blocked.name)) {
      lines.push(
        t(
          `Blocked: ${blocked.name} — ${blocked.reason}`,
          `受限：${blocked.name} — ${blocked.reason}`,
        ),
      );
    }
  }
  return [...new Set(lines)];
}

export function externalExtensionsPickerRows(
  state: ExternalExtensionsPickerState,
  evaluate: ExternalExtensionsPickerInput["evaluate"],
): ExternalExtensionsPickerRow[] {
  const permission = state.permission;
  const view = evaluate(permission);
  const rows: ExternalExtensionsPickerRow[] = (["inherit", "disabled", "selected"] as const).map((mode) => ({
    key: `mode:${mode}`,
    kind: "mode",
    label: `${permission.mode === mode ? "●" : "○"} ${modeLabel(mode)}`,
    selectable: true,
    checked: permission.mode === mode,
  }));
  const selected = new Set(permission.mode === "selected" ? permission.names : []);
  const entries = view.entries;
  const trustedAvailable = trustedNamesFor(view);
  if (entries.length === 0) {
    rows.push({
      key: "info:none",
      kind: "info",
      label: t(
        "No trusted external extensions are registered for this role — register them in global forgeharness.json workerExtensions.",
        "此角色没有已信任的外部扩展 — 请在全局 forgeharness.json 的 workerExtensions 中登记。",
      ),
      selectable: false,
      checked: false,
    });
  }
  for (const entry of entries) {
    const canToggle = (entry.trusted && entry.allowed) || selected.has(entry.name);
    const details: string[] = [];
    if (entry.effective) details.push(t("effective", "生效"));
    if (!entry.trusted) details.push(t("not trusted", "未信任"));
    else if (!entry.allowed) details.push(t("not allowed for this role", "此角色不允许"));
    if (entry.reason && !entry.effective) details.push(entry.reason);
    rows.push({
      key: `entry:${entry.name}`,
      kind: "entry",
      label: entry.name,
      selectable: canToggle,
      checked: selected.has(entry.name),
      ...(details.length ? { detail: details.join("; ") } : {}),
    });
  }
  if (trustedAvailable.length > 0) {
    rows.push({
      key: "action:add",
      kind: "action",
      label: t("Add trusted extension name…", "添加已信任的扩展名称…"),
      selectable: true,
      checked: false,
    });
  } else if (entries.length > 0) {
    rows.push({
      key: "info:no-trusted",
      kind: "info",
      label: t(
        "No addable trusted names — register them in global forgeharness.json workerExtensions (saved legacy names are not trusted).",
        "无可添加的已信任名称 — 请在全局 forgeharness.json 的 workerExtensions 中登记（已保存旧名不视为信任）。",
      ),
      selectable: false,
      checked: false,
    });
  }
  return rows;
}

export function externalExtensionsPickerSelectableIndexes(
  rows: readonly ExternalExtensionsPickerRow[],
): number[] {
  const indexes: number[] = [];
  rows.forEach((row, index) => {
    if (row.selectable) indexes.push(index);
  });
  return indexes;
}

export function moveExternalExtensionsFocus(
  state: ExternalExtensionsPickerState,
  rows: readonly ExternalExtensionsPickerRow[],
  delta: number,
): ExternalExtensionsPickerState {
  const selectable = externalExtensionsPickerSelectableIndexes(rows);
  if (selectable.length === 0) return state;
  let position = selectable.indexOf(state.focusIndex);
  if (position < 0) position = delta >= 0 ? 0 : selectable.length - 1;
  else position = Math.max(0, Math.min(selectable.length - 1, position + delta));
  return { ...state, focusIndex: selectable[position]! };
}

export function toggleExternalExtensionsRow(
  state: ExternalExtensionsPickerState,
  row: ExternalExtensionsPickerRow | undefined,
  evaluate: ExternalExtensionsPickerInput["evaluate"],
): { state: ExternalExtensionsPickerState; addRequested?: boolean } {
  if (!row?.selectable) return { state };
  if (row.key === "mode:inherit") {
    return { state: { ...state, permission: { mode: "inherit", names: [] } } };
  }
  if (row.key === "mode:disabled") {
    return { state: { ...state, permission: { mode: "disabled", names: [] } } };
  }
  if (row.key === "mode:selected") {
    const current = state.permission.mode === "selected" ? state.permission.names : [];
    return { state: { ...state, permission: { mode: "selected", names: current } } };
  }
  if (row.key === "action:add") return { state, addRequested: true };
  if (row.key.startsWith("entry:")) {
    const name = row.key.slice("entry:".length);
    const current = state.permission.mode === "selected" ? [...state.permission.names] : [];
    const next = current.includes(name)
      ? current.filter((item) => item !== name)
      : normalizeNames([...current, name]);
    if (next.length === 0) {
      return { state: { ...state, permission: { mode: "disabled", names: [] } } };
    }
    // Entries are only selectable when trusted+allowed or already saved.
    void evaluate;
    return { state: { ...state, permission: { mode: "selected", names: normalizeNames(next) } } };
  }
  return { state };
}

/**
 * Only globally registered, role-compatible names count as trusted. Saved
 * legacy names are shown separately and are never presented as trusted.
 */
function trustedNamesFor(view: RoleExternalExtensionView): string[] {
  return normalizeNames(view.trusted);
}

function legacySavedNames(initial: DraftPermission): string[] {
  return normalizeNames(initial.mode === "selected" ? initial.names : []);
}

function legacyNamesLine(initial: DraftPermission): string {
  const legacy = legacySavedNames(initial);
  if (legacy.length === 0) return "";
  return t(
    `Saved legacy names (kept as-is if reselected, but not trusted): ${legacy.join(", ")}`,
    `已保存的旧名单（原样重选会保留，但不视为已信任）：${legacy.join(", ")}`,
  );
}

function registryHintLine(): string {
  return t(
    "Trust is registered by the user in global forgeharness.json workerExtensions.",
    "信任由用户在全局 forgeharness.json 的 workerExtensions 中登记。",
  );
}

function standardModeOptions(state: ExternalExtensionsPickerState): {
  options: string[];
  actionByOption: Map<string, "inherit" | "disabled" | "selected" | "cancel">;
} {
  const actionByOption = new Map<string, "inherit" | "disabled" | "selected" | "cancel">();
  const options: string[] = [];
  for (const mode of ["inherit", "disabled", "selected"] as const) {
    const label = `${state.permission.mode === mode ? "●" : "○"} ${modeLabel(mode)}`;
    actionByOption.set(label, mode);
    options.push(label);
  }
  const cancel = t("Cancel", "取消");
  actionByOption.set(cancel, "cancel");
  options.push(cancel);
  return { options, actionByOption };
}

async function standardSelectExternalExtensions(
  ctx: ExtensionCommandContext,
  input: ExternalExtensionsPickerInput,
  state: ExternalExtensionsPickerState,
): Promise<DraftPermission | undefined> {
  for (;;) {
    const view = input.evaluate(state.permission);
    const status = externalExtensionsStatusLines(view);
    const trusted = trustedNamesFor(view);
    const legacyLine = legacyNamesLine(input.initial);
    const title = [
      input.title ?? externalExtensionsPanelTitle(),
      ...status,
      t(
        `Trusted for this role: ${trusted.length > 0 ? trusted.join(", ") : "none"}`,
        `此角色已信任：${trusted.length > 0 ? trusted.join(", ") : "无"}`,
      ),
      ...(legacyLine ? [legacyLine] : []),
      registryHintLine(),
    ].join("\n");
    const { options, actionByOption } = standardModeOptions(state);
    const choice = await ctx.ui.select(title, options);
    const action = choice ? actionByOption.get(choice) : "cancel";
    if (!action || action === "cancel") return undefined;
    if (action === "inherit") return { mode: "inherit", names: [] };
    if (action === "disabled") return { mode: "disabled", names: [] };
    // Explicit selection via comma-separated standard input (works in RPC).
    // Saved legacy names may be kept verbatim; anything else must be trusted.
    const legacy = legacySavedNames(input.initial);
    const availableNote = trusted.length > 0 ? trusted.join(", ") : t("none registered", "未登记");
    let prefill = state.permission.mode === "selected" ? state.permission.names.join(", ") : "";
    for (;;) {
      const raw = await ctx.ui.input(
        t(
          `Specify external extensions — registered trusted: ${availableNote}; legacy saved names are kept as-is (not trusted); comma-separated; empty = none (disabled); Esc = cancel (draft unchanged)`,
          `指定外部扩展 — 已登记可信：${availableNote}；旧名单原样保留（不视为信任）；逗号分隔；留空 = 无（禁用）；Esc = 取消（草稿不变）`,
        ),
        prefill,
      );
      if (raw === undefined) return undefined;
      const names = normalizeNames(raw.split(","));
      if (names.length === 0) return { mode: "disabled", names: [] };
      const unknown = names.filter((name) => !trusted.includes(name) && !legacy.includes(name));
      if (unknown.length > 0) {
        ctx.ui.notify(
          t(
            `Not registered/trusted for this role: ${unknown.join(", ")}. ${registryHintLine()} Nothing changed; choose registered names, keep saved legacy names, or cancel.`,
            `未登记/未信任此角色：${unknown.join(", ")}。${registryHintLine()}未修改；请选择已登记名称、原样保留旧名单或取消。`,
          ),
          "warning",
        );
        prefill = raw;
        continue;
      }
      return { mode: "selected", names };
    }
  }
}

function renderExternalExtensionsLines(
  state: ExternalExtensionsPickerState,
  rows: readonly ExternalExtensionsPickerRow[],
  status: readonly string[],
  width: number,
  title: string,
  help: string,
  height: number,
): string[] {
  const innerWidth = Math.max(10, width);
  const helpLines = wrapTextWithAnsi(help, innerWidth).map((line) => truncateToWidth(line, innerWidth));
  const statusLines: string[] = [];
  for (const line of status) {
    for (const wrapped of wrapTextWithAnsi(line, innerWidth)) {
      statusLines.push(truncateToWidth(wrapped, innerWidth));
    }
  }
  const available = Math.max(1, height - 1 - statusLines.length - helpLines.length);
  const maxOffset = Math.max(0, rows.length - available);
  let offset = state.scrollOffset;
  if (state.focusIndex < offset) offset = state.focusIndex;
  if (state.focusIndex >= offset + available) offset = state.focusIndex - available + 1;
  offset = Math.max(0, Math.min(maxOffset, offset));
  state.scrollOffset = offset;
  const end = Math.min(rows.length, offset + available);
  const lines = [truncateToWidth(title, innerWidth)];
  for (let i = offset; i < end; i++) {
    const row = rows[i]!;
    const focused = i === state.focusIndex;
    const marker = focused ? ">" : " ";
    const box = row.kind === "mode"
      ? (row.checked ? "●" : "○")
      : !row.selectable
        ? "-"
        : row.kind === "action"
          ? "+"
          : row.checked ? "x" : " ";
    const detail = row.detail ? ` — ${row.detail}` : "";
    // Mode labels already include the radio glyph; avoid showing it twice.
    const label = row.kind === "mode"
      ? row.label.replace(/^[●○]\s*/, "")
      : row.label;
    lines.push(truncateToWidth(`${marker} [${box}] ${label}${detail}`, innerWidth));
  }
  if (rows.length > available) {
    lines.push(truncateToWidth(`  ${offset + 1}-${end} ${t("of", "/")} ${rows.length}`, innerWidth));
  }
  lines.push(...statusLines, ...helpLines);
  return lines;
}

async function standardAddNames(
  ctx: ExtensionCommandContext,
  input: ExternalExtensionsPickerInput,
  state: ExternalExtensionsPickerState,
): Promise<ExternalExtensionsPickerState | undefined> {
  const view = input.evaluate(state.permission);
  const trusted = trustedNamesFor(view);
  if (trusted.length === 0) {
    ctx.ui.notify(
      t(
        `No trusted external extensions are registered for this role. ${registryHintLine()}`,
        `此角色没有已信任的外部扩展。${registryHintLine()}`,
      ),
      "warning",
    );
    return undefined;
  }
  let prefill = state.permission.mode === "selected" ? state.permission.names.join(", ") : "";
  for (;;) {
    const raw = await ctx.ui.input(
      t(
        `Add trusted external extensions — available: ${trusted.join(", ")}; comma-separated names; Esc = back`,
        `添加已信任的外部扩展 — 可用：${trusted.join(", ")}；逗号分隔名称；Esc = 返回`,
      ),
      prefill,
    );
    if (raw === undefined) return undefined;
    const names = normalizeNames(raw.split(","));
    if (names.length === 0) return undefined;
    const unknown = names.filter((name) => !trusted.includes(name));
    if (unknown.length > 0) {
      ctx.ui.notify(
        t(
          `Not trusted/allowed for this role: ${unknown.join(", ")}. Choose only trusted names.`,
          `此角色未信任/不允许：${unknown.join(", ")}。请仅选择已信任名称。`,
        ),
        "warning",
      );
      prefill = raw;
      continue;
    }
    return { ...state, permission: { mode: "selected", names } };
  }
}

export async function runExternalExtensionsPicker(
  ctx: ExtensionCommandContext,
  input: ExternalExtensionsPickerInput,
): Promise<DraftPermission | undefined> {
  let state = createExternalExtensionsPickerState(input.initial);
  const title = input.title ?? externalExtensionsPanelTitle();
  if (isExplicitNonTui(ctx) || typeof ctx.ui.custom !== "function") {
    return await standardSelectExternalExtensions(ctx, input, state);
  }
  for (;;) {
    const result = await ctx.ui.custom<{
      submitted: boolean;
      state: ExternalExtensionsPickerState;
      addRequested?: boolean;
    }>(
      (tui, _theme, _kb, done) => {
        const component: Component = {
          handleInput: (data: string) => {
            const rows = externalExtensionsPickerRows(state, input.evaluate);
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
            if (matchesKey(data, "up") || matchesKey(data, "k")) {
              next = moveExternalExtensionsFocus(state, rows, -1);
            } else if (matchesKey(data, "down") || matchesKey(data, "j")) {
              next = moveExternalExtensionsFocus(state, rows, 1);
            } else if (matchesKey(data, "pageUp")) {
              next = moveExternalExtensionsFocus(state, rows, -8);
            } else if (matchesKey(data, "pageDown")) {
              next = moveExternalExtensionsFocus(state, rows, 8);
            } else if (matchesKey(data, "home")) {
              next = moveExternalExtensionsFocus(state, rows, -rows.length);
            } else if (matchesKey(data, "end")) {
              next = moveExternalExtensionsFocus(state, rows, rows.length);
            } else if (matchesKey(data, "space") || matchesKey(data, "x")) {
              const row = rows[state.focusIndex];
              const toggled = toggleExternalExtensionsRow(state, row, input.evaluate);
              if (toggled.addRequested) {
                done({ submitted: false, state, addRequested: true });
                return;
              }
              next = toggled.state;
            }
            if (next !== state) {
              state = next;
              tui.requestRender();
            }
          },
          render: (width: number) => {
            const innerWidth = Math.max(10, width - 2);
            const rows = externalExtensionsPickerRows(state, input.evaluate);
            const view = input.evaluate(state.permission);
            const status = externalExtensionsStatusLines(view);
            const help = t(
              "↑/↓ move  Space choose  Enter confirm  Esc cancel (draft unchanged)",
              "↑/↓ 移动  空格 选择  Enter 确认  Esc 取消（草稿不变）",
            );
            const terminalRows = Math.max(8, (tui as TUI).terminal?.rows ?? 24);
            const lines = renderExternalExtensionsLines(
              state,
              rows,
              status,
              innerWidth,
              title,
              help,
              terminalRows,
            );
            const rendered = lines.map((line) => ` ${truncateToWidth(line, innerWidth)}`);
            while (rendered.length < terminalRows) rendered.push(" ");
            return rendered;
          },
          invalidate: () => {},
        };
        return component;
      },
      { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" } },
    );
    if (!result) return undefined;
    state = result.state;
    if (result.addRequested) {
      const next = await standardAddNames(ctx, input, state);
      if (!next) continue;
      state = next;
      continue;
    }
    if (!result.submitted) return undefined;
    const permission = state.permission;
    if (permission.mode === "selected" && permission.names.length === 0) {
      return { mode: "disabled", names: [] };
    }
    return permission.mode === "selected"
      ? { mode: "selected", names: normalizeNames(permission.names) }
      : { mode: permission.mode, names: [] };
  }
}

/** Test/inspection helper: pure text width bound for a rendered line. */
export function externalExtensionsLineWidth(line: string): number {
  return visibleWidth(line);
}
