/**
 * Focusable, scroll-stable multi-select and option-list components.
 *
 * The pure state helpers are UI independent so focus/scroll/selection
 * semantics can be tested without a terminal; the `Component` wrapper reuses
 * tui-shim width/key utilities and returns only an intent through `done()`.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { DraftPermission, DraftTools } from "../forge/pool/role-draft.js";
import { type Component, type TUI } from "./tui-shim.js";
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
export declare function createChecklistState(items: ChecklistItem[], options?: {
    selected?: Iterable<string>;
    focusKey?: string;
}): ChecklistState;
export declare function moveChecklistFocus(state: ChecklistState, delta: number): ChecklistState;
export declare function setChecklistFocus(state: ChecklistState, key: string): ChecklistState;
/** Toggle checkbox or select radio item. Disabled rows never change selection. */
export declare function toggleChecklistItem(state: ChecklistState, key?: string | undefined): ChecklistState;
export declare function ensureChecklistVisible(state: ChecklistState, viewportRows: number): ChecklistState;
export interface ChecklistRenderOptions {
    title: string;
    help?: string;
    status?: string;
    height: number;
    width: number;
}
export declare function renderChecklistLines(state: ChecklistState, options: ChecklistRenderOptions): string[];
export declare class ChecklistComponent implements Component {
    private tui;
    private title;
    private help;
    private onResult;
    private status?;
    private state;
    private closed;
    constructor(tui: TUI, initial: ChecklistState, title: string, help: string | undefined, onResult: (result: {
        selected: string[];
        focusKey?: string;
        scrollOffset: number;
    } | undefined) => void, status?: string | undefined);
    handleInput(data: string): void;
    render(width: number): string[];
    invalidate(): void;
}
export declare function runChecklist(ctx: ExtensionCommandContext, input: {
    title: string;
    help?: string;
    status?: string;
    items: ChecklistItem[];
    initial?: ChecklistState;
}): Promise<{
    selected: string[];
    focusKey?: string;
    scrollOffset: number;
} | undefined>;
export interface ToolsPickerState {
    mode: "default" | "none" | "selected" | "wildcard" | "invalid";
    names: string[];
    focusIndex: number;
    scrollOffset: number;
    invalidValue?: string;
}
export declare function createToolsPickerState(tools: DraftTools, invalidValue?: string): ToolsPickerState;
export declare function toDraftTools(state: ToolsPickerState): DraftTools;
export interface ToolsPickerRow {
    key: string;
    kind: "mode" | "tool" | "info";
    label: string;
    selectable: boolean;
    checked: boolean;
    detail?: string;
}
export declare function toolsPickerRows(state: ToolsPickerState): ToolsPickerRow[];
export declare function selectableToolRowIndexes(rows: ToolsPickerRow[]): number[];
export declare function moveToolPickerFocus(state: ToolsPickerState, delta: number): ToolsPickerState;
export declare function toggleToolPickerRow(state: ToolsPickerState, rowIndex?: number): ToolsPickerState;
export declare function runToolsPicker(ctx: ExtensionCommandContext, initial: DraftTools, options?: {
    title?: string;
    status?: string;
}): Promise<DraftTools | undefined>;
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
export declare function createPermissionPickerState(permission: DraftPermission): PermissionPickerState;
export declare function permissionPickerRows(state: PermissionPickerState, options: {
    field: "skills" | "extensions";
    discovered: string[];
    notFound?: string[];
    unavailableNote?: string;
}): PermissionPickerRow[];
export declare function movePermissionFocus(state: PermissionPickerState, rows: PermissionPickerRow[], delta: number): PermissionPickerState;
export declare function togglePermissionRow(state: PermissionPickerState, row: PermissionPickerRow): {
    state: PermissionPickerState;
    addRequested?: boolean;
};
export declare function runPermissionPicker(ctx: ExtensionCommandContext, input: {
    field: "skills" | "extensions";
    initial: DraftPermission;
    discovered: string[];
    notFound?: string[];
    unavailableNote?: string;
    title?: string;
}): Promise<DraftPermission | undefined>;
/** Small helper for custom content overlays to wrap+truncate every line. */
export declare function clampLines(lines: string[], width: number): string[];
