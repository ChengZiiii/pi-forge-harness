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
  if (target.issue) return `Unavailable: ${target.issue}`;
  return target.exists ? "(no description)" : "(not created)";
}

function modelLabelFor(view?: RoleEffectiveView): string {
  if (!view) return "model: unknown";
  const cap = view.modelCapability;
  if (cap.status === "inherit") {
    if (view.thinkingCapability.value) return `model: inherit · thinking: ${view.thinkingCapability.value}`;
    return "model: inherit";
  }
  const ref = cap.modelRef ?? "?";
  if (cap.status === "available") return `model: ${ref}${view.thinkingCapability.value ? ` · thinking: ${view.thinkingCapability.value}` : ""}`;
  return `model: ${ref} (${cap.status})`;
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
          ? "Built-in (available)"
          : "none";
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
  const status = [
    row.scopeLabel,
    row.enabled ? "enabled" : "disabled",
    row.statusLabel === "active" ? "active" : row.statusLabel,
    ...(row.shadowed ? ["shadowed"] : []),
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
  const full = "• Project  ◦ Global  ◆ Built-in · legend is not selectable";
  if (visibleWidth(full) <= width) return full;
  const compact = "• Project ◦ Global ◆ Built-in (not selectable)";
  if (visibleWidth(compact) <= width) return compact;
  return truncateToWidth(full, width);
}

function rolePoolHelpLines(width: number, empty: boolean): string[] {
  const full = empty
    ? "n New role   / Search   t Change source   r Refresh   q Back"
    : "↑/↓ move  Enter open  n New  / Search  t Source  r Refresh  q Back";
  if (visibleWidth(full) <= width) return [full];
  const compact = empty
    ? "n New · / Search · t Scope · r Refresh · q Back"
    : "↑↓ Enter · n New · / Search · t Scope · r Refresh · q Back";
  if (visibleWidth(compact) <= width) return [compact];
  return wrapTextWithAnsi(compact, Math.max(8, width)).map((line) => truncateToWidth(line, width));
}

export function renderRolePoolLines(input: RolePoolRenderInput): string[] {
  const width = Math.max(12, input.width);
  const compact = width < 80;
  const lines: string[] = [];
  const queryLabel = input.state.query.trim() ? `search "${input.state.query.trim()}"` : "no search";
  const scopeLabel = input.state.scopeFilter === "all" ? "all sources" : displayRoleScope(input.state.scopeFilter);
  const title = input.title ?? "Role Pool";
  lines.push(truncateToWidth(`${title} (${input.rows.length}) — ${scopeLabel} · ${queryLabel}${input.env && !input.env.projectTrusted ? " · project untrusted" : ""}`, width));
  if (!input.rows.length) {
    lines.push("");
    const message = input.emptyMessage
      ?? (input.state.query.trim()
        ? `No roles match "${input.state.query.trim()}".`
        : "No roles in this source.");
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
    lines.push(truncateToWidth(`  ${offset + 1}-${end} of ${input.rows.length}`, width));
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
  // resolves undefined without rendering).
  const options = [
    ...input.rows.map((row) => `${row.name} [${row.scopeLabel} · ${row.statusLabel}] — ${row.description}`),
  ];
  if (!options.length) {
    const action = await ctx.ui.select(input.title ?? "Role Pool", ["New role", "Search", "Change source", "Refresh", "Back"]);
    if (action === "New role") return { action: "new" };
    if (action === "Search") return { action: "search" };
    if (action === "Change source") return { action: "scope" };
    if (action === "Refresh") return { action: "refresh" };
    return action === "Back" || !action ? { action: "back" } : undefined;
  }
  const choice = await ctx.ui.select(`${input.title ?? "Role Pool"} (${input.rows.length})`, options);
  if (!choice) return { action: "back" };
  const idx = options.indexOf(choice);
  const row = input.rows[idx];
  return row ? { action: "open", key: row.key } : { action: "back" };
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
