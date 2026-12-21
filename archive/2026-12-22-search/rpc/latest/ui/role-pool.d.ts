/**
 * Role pool list state and custom list surface.
 *
 * Selection is keyed by stable RoleTarget identity (never by a rendered
 * label). Refresh rebuilds from disk, preserves query/scope and a still
 * existing selection, and never reorders rows based on cursor memory.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ModelRegistry } from "../model-resolver.js";
import { type RoleEffectiveView } from "../forge/pool/role-effective.js";
import { type RoleEnvironment, type RoleScope, type RoleTarget } from "../forge/pool/role-target.js";
import { type Component, type TUI } from "./tui-shim.js";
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
export declare function createRolePoolState(initial?: Partial<RolePoolState>): RolePoolState;
export declare function loadRolePoolSnapshot(env: RoleEnvironment, modelRegistry?: ModelRegistry): Promise<RolePoolSnapshot>;
export declare function buildRoleRows(snapshot: RolePoolSnapshot, state: RolePoolState): RoleRow[];
/**
 * Reconcile list state after a refresh while preserving query and scope.
 * If the selected target disappeared, pick the nearest surviving row from
 * the old visible neighbor instead of silently jumping to the top.
 */
export declare function reconcileRolePoolState(previousRows: RoleRow[], snapshot: RolePoolSnapshot, state: RolePoolState): {
    state: RolePoolState;
    rows: RoleRow[];
    selectionLost: boolean;
};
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
export declare function renderRolePoolLines(input: RolePoolRenderInput): string[];
export type RolePoolAction = ({
    action: "open";
    key: string;
} | {
    action: "search";
} | {
    action: "refresh";
} | {
    action: "scope";
} | {
    action: "new";
} | {
    action: "back";
}) & {
    selectedKey?: string;
    scrollOffset?: number;
};
export declare class RolePoolComponent implements Component {
    private tui;
    private onResult;
    private header;
    private rows;
    private state;
    private closed;
    constructor(tui: TUI, rows: RoleRow[], state: RolePoolState, onResult: (result: RolePoolAction | undefined) => void, header?: {
        title?: string;
        env?: RoleEnvironment;
    });
    private get focusIndex();
    private move;
    private finish;
    handleInput(data: string): void;
    render(width: number): string[];
    invalidate(): void;
}
export declare function showRolePoolComponent(ctx: ExtensionCommandContext, input: {
    rows: RoleRow[];
    state: RolePoolState;
    snapshot: RolePoolSnapshot;
    title?: string;
}): Promise<RolePoolAction | undefined>;
export declare function cycleScopeFilter(current: RoleScopeFilter): RoleScopeFilter;
/** Locate a target from a stable key, never by display label. */
export declare function findTargetByKey(snapshot: RolePoolSnapshot, key: string): RoleTarget | undefined;
/** Fill a missing selectedKey with the first row after filtering. */
export declare function ensureRolePoolSelection(rows: RoleRow[], state: RolePoolState): RolePoolState;
